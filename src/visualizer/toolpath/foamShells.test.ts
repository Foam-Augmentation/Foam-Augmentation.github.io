import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import Printer from '../../printer/Printer';
import type Visualizer from '../Visualizer';
import type { EverydayModel, ToolpathConfig } from '../types/modelTypes';
import type { PathPoint } from './pathTypes';
import { FEATURE } from './pathTypes';
import { featureGroupOf } from './toolpathPreview';
import { parsePrusaGcode } from './prusaGcode';
import type { PrusaSliceRequest, PrusaSlicerBridge } from './prusaSlicer';
import { PrusaConnection, buildSharedPrusaConfig } from './prusaConnection';
import { DEFAULT_FOAM_SUPPORT_CONFIG, buildSupportPrusaConfig, type FoamSupportConfig } from './foamSupports';
import { DEFAULT_REGULAR_CONFIG } from './regularSlicer';
import { coilDiameter } from './coilModel';
import { generateFoamToolpath } from './generateFoamToolpath';
import { buildPrintGcode } from './buildGcode';
import { extractFoamRegionsInShell, extractShellRegions, type ShellSlice } from '../utils/shellRegions';
import {
    DEFAULT_FOAM_SHELL_CONFIG,
    buildShellPrusaConfig,
    extractShellLayers,
    validateFoamShellConfig,
    type FoamShellConfig,
} from './foamShells';

const LAYER = 0.1;
const WIDTH = 0.45;
/** The cross-section of an ordinary line, and the filament (mm) one mm of it takes. */
const BEAD = LAYER * (WIDTH - LAYER * (1 - Math.PI / 4));
const FILAMENT_PER_MM = BEAD / (Math.PI * (1.75 / 2) ** 2);
const OPTIONS = { filamentDiameter: 1.75, layerHeight: LAYER, lineWidth: WIDTH };

/** A square loop as PrusaSlicer writes it, ending 0.06 mm short of where it started. */
function loop(type: string, x: number, y: number, half: number, flow = 1): string[] {
    const e = (length: number) => (length * FILAMENT_PER_MM * flow).toFixed(5);
    return [
        `G1 X${x + half} Y${y + half} F7800`, `;TYPE:${type}`,
        `G1 X${x - half} Y${y + half} E${e(2 * half)}`, `G1 X${x - half} Y${y - half} E${e(2 * half)}`,
        `G1 X${x + half} Y${y - half} E${e(2 * half)}`, `G1 X${x + half} Y${y + half - 0.06} E${e(2 * half - 0.06)}`,
    ];
}

/** Parallel solid lines across a square, one after the other. */
function fill(type: string, x: number, y: number, half: number, flow = 1): string[] {
    const lines: string[] = [];
    for (let dy = -half; dy <= half; dy += 0.43) {
        lines.push(`G1 X${x - half} Y${(y + dy).toFixed(3)} F7800`, `;TYPE:${type}`, `G1 X${x + half} E${(2 * half * FILAMENT_PER_MM * flow).toFixed(5)}`);
    }
    return lines;
}

/**
 * What PrusaSlicer prints for an upright square block with two walls: each layer's inner and outer
 * loop, and solid lines in as many of the lowest and highest layers as the settings ask for.
 */
function blockGcode(ini: string, size: number, height: number, x: number, y: number): string {
    const setting = (key: string) => Number(new RegExp(`^${key} = (.*)$`, 'm').exec(ini)![1]);
    const count = Math.round(height / LAYER);
    const lines: string[] = [];
    for (let n = 1; n <= count; n++) {
        lines.push(';LAYER_CHANGE', `G1 Z${(n * LAYER).toFixed(1)} F7800`);
        lines.push(...loop('Perimeter', x, y, size / 2 - 0.654), ...loop('External perimeter', x, y, size / 2 - 0.225));
        if (n <= setting('bottom_solid_layers')) lines.push(...fill('Solid infill', x, y, size / 2 - 0.9));
        if (n > count - setting('top_solid_layers')) {
            // The lowest top layer comes as thick strands: PrusaSlicer sees nothing under it.
            const lowest = n === count - setting('top_solid_layers') + 1;
            lines.push(...fill(lowest ? 'Bridge infill' : 'Top solid infill', x, y, size / 2 - 0.9, lowest ? 3 : 1));
        }
    }
    return lines.join('\n');
}

/** A desktop-app bridge that "slices" the block it is given, and keeps the requests. */
function blockBridge(size: number, height: number, x = 100, y = 100): PrusaSlicerBridge & { requests: PrusaSliceRequest[] } {
    const requests: PrusaSliceRequest[] = [];
    return {
        requests,
        status: async () => ({ available: true }),
        slice: async request => {
            requests.push(request);
            return { gcode: blockGcode(request.ini, size, height, x, y) };
        },
    };
}

/** The lowest z in a binary STL. */
function stlBottom(stl: Uint8Array): number {
    const view = new DataView(stl.buffer, stl.byteOffset, stl.byteLength);
    let low = Infinity;
    for (let t = 0; t < view.getUint32(80, true); t++) {
        for (let v = 0; v < 3; v++) low = Math.min(low, view.getFloat32(84 + 50 * t + 12 + 12 * v + 8, true));
    }
    return low;
}

describe('extractShellLayers', () => {
    const read = (lines: string[], origin?: THREE.Vector3) =>
        extractShellLayers(parsePrusaGcode([';LAYER_CHANGE', 'G1 X0 Y0 Z.1 F7800', ...lines].join('\n'), { extruder: 0 }), { ...OPTIONS, origin });

    it('closes a loop that stops short of its start, and keeps its width', () => {
        const [layer] = read(loop('External perimeter', 10, 10, 5));
        expect(layer.top).toBeCloseTo(0.1, 6);
        const [line] = layer.lines;
        expect(line).toMatchObject({ closed: true, solid: false });
        expect(line.widths).toHaveLength(line.points.length);
        line.widths.forEach(width => expect(width).toBeCloseTo(WIDTH, 2));
    });

    it('keeps a width that changes along the line, as Arachne makes them', () => {
        const [layer] = read(['G1 X0 Y5', ';TYPE:Perimeter', `G1 X10 E${(10 * FILAMENT_PER_MM).toFixed(5)}`, `G1 X20 E${(20 * FILAMENT_PER_MM).toFixed(5)}`]);
        const [line] = layer.lines;
        expect(line.closed).toBe(false);
        expect(line.beadAreas[1] / line.beadAreas[0]).toBeCloseTo(2, 2);
        expect(line.widths[1]).toBeGreaterThan(0.8);
    });

    it('prints the strands PrusaSlicer hangs under the top layers as an ordinary layer', () => {
        const [layer] = read(fill('Bridge infill', 10, 10, 5, 3));
        layer.lines.forEach(line => {
            expect(line.solid).toBe(true);
            line.beadAreas.forEach(area => expect(area).toBeCloseTo(BEAD, 6));
        });
    });

    it('leaves out everything else, and moves the lines to where the object is', () => {
        const [layer] = read([...loop('Support material', 30, 30, 5), ...loop('Skirt/Brim', 10, 10, 9), ...loop('Perimeter', 10, 10, 5)], new THREE.Vector3(10, 10, 0));
        expect(layer.lines).toHaveLength(1);
        layer.lines[0].points.forEach(p => expect(Math.max(Math.abs(p.x), Math.abs(p.y))).toBeCloseTo(5, 6));
    });
});

describe('shell settings', () => {
    it('asks for two wall loops and two bottom layers by default, and no top layers', () => {
        expect(buildShellPrusaConfig(new Printer(), DEFAULT_FOAM_SHELL_CONFIG)).toMatchObject({
            perimeter_generator: 'arachne',
            perimeters: '2',
            layer_height: '0.1',
            // PrusaSlicer's own first layer would be 0.2 mm wide in 0.1 mm layers.
            first_layer_extrusion_width: '0.45',
            fill_density: '0%',
            top_solid_layers: '0',
            bottom_solid_layers: '2',
            support_material: '0',
            // PrusaSlicer's default, which keeps bottom and top layers whole on shallow slopes.
            ensure_vertical_shell_thickness: 'enabled',
        });
    });

    it('switches bottom and top layers on separately', () => {
        const layers = (config: Partial<FoamShellConfig>) => {
            const { bottom_solid_layers, top_solid_layers } = buildShellPrusaConfig(new Printer(), { ...DEFAULT_FOAM_SHELL_CONFIG, ...config });
            return [bottom_solid_layers, top_solid_layers];
        };
        expect(layers({ bottomSolidLayers: 4 })).toEqual(['4', '0']);
        expect(layers({ bottomLayers: false })).toEqual(['0', '0']);
        expect(layers({ bottomLayers: false, topLayers: true, topSolidLayers: 3 })).toEqual(['0', '3']);
    });

    it('refuses a shell without lines or layers', () => {
        expect(() => validateFoamShellConfig(new Printer(), { ...DEFAULT_FOAM_SHELL_CONFIG, perimeters: 0 }, 'box')).toThrow(/wall loops/);
        expect(() => validateFoamShellConfig(new Printer(), { ...DEFAULT_FOAM_SHELL_CONFIG, topSolidLayers: 1.5 }, 'box')).toThrow(/top solid layers/);
        expect(() => validateFoamShellConfig(new Printer(), { ...DEFAULT_FOAM_SHELL_CONFIG, layerHeight: 0.5 }, 'box')).toThrow(/layer height/);
        expect(() => validateFoamShellConfig(new Printer(), DEFAULT_FOAM_SHELL_CONFIG, 'box')).not.toThrow();
    });
});

describe('PrusaConnection.shells', () => {
    const part = (objectId: number, z: number) => ({
        mesh: new THREE.Mesh(new THREE.BoxGeometry(20, 20, 6).translate(0, 0, z)),
        offset: new THREE.Vector3(100, 100, 0), name: `part ${objectId}`, objectId, config: { ...DEFAULT_FOAM_SHELL_CONFIG },
    });

    it('slices every Foam Print on its own, standing on the bed', async () => {
        const bridge = blockBridge(20, 6);
        const shells = await new PrusaConnection(new Printer(), bridge).shells([part(1, 0), part(2, 7)]);
        expect([...shells.keys()]).toEqual([1, 2]);
        bridge.requests.forEach(request => {
            expect(request.parts).toHaveLength(1);
            expect(stlBottom(request.parts[0].stl)).toBeCloseTo(0, 5);
        });
        expect(shells.get(1)!.layers).toHaveLength(60);
    });

    it('says so when PrusaSlicer prints nothing', async () => {
        const prusa = new PrusaConnection(new Printer(), { status: async () => ({ available: true }), slice: async () => ({ gcode: '' }) });
        expect((await prusa.shells([part(1, 0)])).size).toBe(0);
        expect(prusa.notes).toHaveLength(1);
    });
});

describe('PrusaConnection.foamPrints', () => {
    const SUPPORTS: FoamSupportConfig = { ...DEFAULT_FOAM_SUPPORT_CONFIG, supports: 'everywhere' };
    const part = (shell: Partial<FoamShellConfig>, supports?: Partial<FoamSupportConfig>, z = 0) => ({
        mesh: new THREE.Mesh(new THREE.BoxGeometry(20, 20, 6).translate(0, 0, 3)),
        offset: new THREE.Vector3(100, 100, z), name: 'part', objectId: 1,
        shellConfig: { ...DEFAULT_FOAM_SHELL_CONFIG, bottomLayers: false, ...shell },
        supportConfig: supports && { ...SUPPORTS, ...supports },
    });
    /** A block with a line of support beside it on every layer. */
    const bridge = () => {
        const block = blockBridge(20, 6);
        return {
            ...block,
            slice: async (request: PrusaSliceRequest) => {
                const { gcode } = await block.slice(request);
                if (!/^support_material = 1$/m.test(request.ini)) return { gcode };
                return { gcode: gcode.replace(/^(G1 Z.*)$/gm, `$1\n${loop('Support material', 130, 100, 5).join('\n')}`) };
            },
        };
    };
    const slice = async (print: ReturnType<typeof part>, printer = new Printer()) => {
        const from = bridge();
        const result = await new PrusaConnection(printer, from).foamPrints([print]);
        return { runs: from.requests.length, shell: result.shells.get(1)!, supports: result.supports.get(1) };
    };

    it('runs PrusaSlicer once when the shell and the supports have the same layer height', async () => {
        const { runs, shell, supports } = await slice(part({ layerHeight: 0.1 }, { supportLayerHeight: 0.1 }));
        expect(runs).toBe(1);
        // Each gets its own lines out of that run.
        expect(shell.layers).toHaveLength(60);
        shell.layers.forEach(layer => expect(layer.lines).toHaveLength(2));
        expect(supports).toHaveLength(60);
        supports!.forEach(island => expect(island.path.every(p => p.point.x > 120)).toBe(true));
    });

    it('runs it once for each otherwise', async () => {
        expect((await slice(part({ layerHeight: 0.1 }, { supportLayerHeight: 0.2 }))).runs).toBe(2);
        // The supports of an object in the air reach down to the bed; its shell is sliced standing on it.
        expect((await slice(part({}, { supportLayerHeight: 0.1 }, 5))).runs).toBe(2);
        const printer = new Printer();
        printer.extruders[3].nozzleDiameter = 0.6;
        expect((await slice(part({}, { supportLayerHeight: 0.1 }), printer)).runs).toBe(2);
        // No supports: only the shell.
        expect((await slice(part({}))).runs).toBe(1);
        expect((await slice(part({}, { supports: 'none', supportLayerHeight: 0.1 }))).runs).toBe(1);
    });

    it('slices for both with the shell of the one and the supports of the other', () => {
        const printer = new Printer();
        const shell = { ...DEFAULT_FOAM_SHELL_CONFIG, perimeters: 3, bottomLayers: true };
        const supports = { ...SUPPORTS, supportLayerHeight: 0.1 };
        const shared = buildSharedPrusaConfig(printer, shell, supports);
        const alone = buildSupportPrusaConfig(printer, supports);
        const own = buildShellPrusaConfig(printer, shell);
        for (const key of Object.keys(shared)) {
            if (/^support_material|_speed$|^dont_support_bridges$|temperature$/.test(key)) expect(shared[key], key).toBe(alone[key]);
        }
        for (const key of ['perimeters', 'bottom_solid_layers', 'top_solid_layers', 'layer_height', 'fill_density', 'perimeter_extrusion_width', 'perimeter_generator']) {
            expect(shared[key], key).toBe(own[key]);
        }
        // Supports take their width from it when they have none of their own.
        expect(shared).not.toHaveProperty('extrusion_width');
    });
});

// ---------------------------------------------------------------------------------------------
// The regions and the print.
// ---------------------------------------------------------------------------------------------

function toolpathConfig(): ToolpathConfig {
    return {
        deltaZ: 1.2, hStar: 5, hStarEnd: 5, vStar: 0.15, vStarEnd: 0.15, deltaL: 1.3, deltaLEnd: 1.3,
        senseDeltaZ: 1.7, senseHStar: 6, senseHStarEnd: 6, senseVStar: 0.15, SenseVStarEnd: 0.15,
        senseDeltaL: 1.7, senseDeltaLEnd: 1.7,
        gridSize: 4, initialFoamLayerCount: 0, middleSenseLayerCount: 0, finalFoamLayerCount: 0,
        edot: 35, senseEdot: 50, bumpSpacingX: 10, bumpSpacingY: 10, bumpScale: 1, generateBumps: false,
        curveAugment: false, steepnessThreshold: 60, flatLayerZOffset: 3, additionalCurveLayers: 0,
    };
}

/** A 20 x 20 mm Foam Print block on the bed at (100, 100). */
function block(height: number, shellConfig: Partial<FoamShellConfig> = {}): EverydayModel {
    const geometry = new THREE.BoxGeometry(20, 20, height).translate(0, 0, height / 2);
    const mesh = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial());
    mesh.position.set(100, 100, 0);
    return {
        objectId: 5, kind: 'foam', name: 'block', mesh, geometry,
        regularConfig: { ...DEFAULT_REGULAR_CONFIG },
        // Walls only, unless the test asks for more.
        shellConfig: { ...DEFAULT_FOAM_SHELL_CONFIG, bottomLayers: false, ...shellConfig },
        transformType: 'move', transformX: { x: 0 }, transformY: { y: 0 }, transformZ: { z: 0 },
        gradient: { width: 1, height: 1, sampleColor: () => ({ r: 255, g: 255, b: 255, a: 255 }) },
        toolpathConfig: toolpathConfig(), initialConfig: toolpathConfig(), initialOffset: 0,
    };
}

async function shellOf(model: EverydayModel, height: number): Promise<ShellSlice> {
    const shells = await new PrusaConnection(new Printer(), blockBridge(20, height)).shells([{
        mesh: model.mesh, offset: model.mesh.position, name: model.name, objectId: 5, config: model.shellConfig!,
    }]);
    return shells.get(5)!;
}

describe('the regions of a block with a shell from PrusaSlicer', () => {
    const regionsOf = async (height: number, config: Partial<FoamShellConfig>) => {
        const model = block(height, config);
        const shell = await shellOf(model, height);
        const { regions, levels } = extractShellRegions(model.mesh, shell);
        return { shells: regions, levels, foam: extractFoamRegionsInShell(model.mesh, shell, levels, 1.2, 0.6) };
    };

    it('leaves the foam what is inside the walls, less the gap', async () => {
        const { shells, foam } = await regionsOf(6, {});
        expect(shells).toHaveLength(60);
        expect(shells[0].contour.every(p => Math.abs(Math.max(Math.abs(p.x), Math.abs(p.y)) - 9.775) < 0.07)).toBe(true);
        // Outline 10, inner loop at 9.346, its inner face half a line further in, and the gap.
        const reach = Math.max(...foam[0].contour.map(p => p.x));
        expect(reach).toBeCloseTo(9.346 - WIDTH / 2 - 0.6, 1);
        expect(foam.map(region => region.height.toFixed(1))).toEqual(['0.0', '1.2', '2.4', '3.6', '4.8']);
    });

    it('leaves no foam at the notch where a wall loop starts and ends', () => {
        // A tube of 15 mm around a hole of 6 mm. Each loop ends 0.06 mm short of its start, and a
        // little further in or out, as PrusaSlicer's do.
        const shape = new THREE.Shape().absarc(0, 0, 15, 0, Math.PI * 2);
        shape.holes.push(new THREE.Path().absarc(0, 0, 6, 0, Math.PI * 2, true));
        const mesh = new THREE.Mesh(new THREE.ExtrudeGeometry(shape, { depth: 3, bevelEnabled: false, curveSegments: 32 }));
        const loopAt = (radius: number, start: number, z: number) => {
            const angles = [...Array.from({ length: 64 }, (_, i) => start + i * Math.PI / 32), start + Math.PI * 2 - 0.06 / radius];
            const points = angles.map((a, i) => {
                const r = radius + (i === 64 ? 0.004 : 0);
                return new THREE.Vector3(Math.round(r * Math.cos(a) * 1000) / 1000, Math.round(r * Math.sin(a) * 1000) / 1000, z);
            });
            return { points, closed: true, solid: false, widths: points.map(() => WIDTH), beadAreas: points.map(() => BEAD) };
        };
        const layers = Array.from({ length: 30 }, (_, i) => {
            const top = (i + 1) * LAYER;
            return { top, lines: [14.77, 14.35, 6.64, 6.22].map(radius => loopAt(radius, i * 0.21, top)) };
        });
        const shell: ShellSlice = { layers, layerHeight: LAYER, lineWidth: WIDTH, bottomSolidLayers: 0, topSolidLayers: 0 };
        const { levels } = extractShellRegions(mesh, shell);
        // Every layer's area, not only those a foam layer happens to start in.
        const foam = extractFoamRegionsInShell(mesh, shell, levels, LAYER, 0.6);
        expect(foam).toHaveLength(30);
        for (const region of foam) {
            const radii = [region.contour, ...region.holes].flat().map(p => Math.hypot(p.x, p.y));
            expect(Math.max(...radii)).toBeLessThan(13.6);
            expect(Math.min(...radii)).toBeGreaterThan(7.4);
        }
    });

    it('starts the foam on top of the bottom layers', async () => {
        const { foam } = await regionsOf(6, { bottomLayers: true });
        expect(foam.map(region => region.height.toFixed(1))).toEqual(['0.2', '1.4', '2.6', '3.8', '5.0']);
    });

    it('keeps the foam over the solid infill behind the walls of a slope', () => {
        const model = block(6);
        // Two wall loops all the way up, and a strip of solid lines at x 6 to 8 in some layers.
        const line = (points: number[][], closed: boolean, z: number) => ({
            points: points.map(([x, y]) => new THREE.Vector3(x, y, z)), closed, solid: !closed,
            widths: points.slice(closed ? 0 : 1).map(() => WIDTH), beadAreas: points.slice(closed ? 0 : 1).map(() => BEAD),
        });
        const ring = (half: number) => [[half, half], [-half, half], [-half, -half], [half, -half]];
        const reach = (from: number, to: number) => {
            const layers = Array.from({ length: 60 }, (_, i) => {
                const top = (i + 1) * LAYER;
                const strip = [6, 6.43, 6.86, 7.29, 7.72].map(x => line([[x, -9], [x, 9]], false, top));
                return { top, lines: [line(ring(9.775), true, top), line(ring(9.346), true, top), ...(i >= from && i < to ? strip : [])] };
            });
            const shell: ShellSlice = { layers, layerHeight: LAYER, lineWidth: WIDTH, bottomSolidLayers: 2, topSolidLayers: 2 };
            const { levels } = extractShellRegions(model.mesh, shell);
            // The foam layer from 2.6 to 3.8 mm.
            const region = extractFoamRegionsInShell(model.mesh, shell, levels, 1.2, 0.6).find(r => r.height.toFixed(1) === '2.6')!;
            return Math.max(...region.contour.map(p => p.x));
        };
        const open = reach(0, 0);
        // Open again above the strip: a bottom layer, with foam on top.
        expect(reach(26, 28)).toBeCloseTo(open, 3);
    });

    it('leaves out a foam layer the top layers start in the lower half of, and keeps it otherwise', async () => {
        // Top layers from 6.3 and from 6.7; the layer in question starts at 6.0.
        expect((await regionsOf(6.5, { topLayers: true })).foam.map(region => region.height.toFixed(1))).not.toContain('6.0');
        expect((await regionsOf(6.9, { topLayers: true })).foam.map(region => region.height.toFixed(1))).toContain('6.0');
        expect((await regionsOf(6.5, {})).foam.map(region => region.height.toFixed(1))).toContain('6.0');
    });
});

describe('a Foam Print with a shell from PrusaSlicer', () => {
    const fakeVisualizer = (printer: Printer) => ({ scene: new THREE.Scene(), printer, config: {} } as unknown as Visualizer);
    const print = async (height: number, config: Partial<FoamShellConfig>) => {
        const printer = new Printer();
        const model = block(height, config);
        const shell = await shellOf(model, height);
        return { printer, shell, path: generateFoamToolpath(fakeVisualizer(printer), [model], { preview: false, purgeLine: false, shells: new Map([[5, shell]]) }) };
    };
    const ofShell = (p: PathPoint) => p.feature === FEATURE.shell || p.feature === FEATURE.solidInfill;
    /** The plastic (mm^3) a path lays in the shell. */
    const plastic = (path: PathPoint[]) => path.reduce((sum, p, i) =>
        p.travel || !ofShell(p) ? sum : sum + p.beadArea! * p.point.distanceTo(path[i - 1].point), 0);

    it('lays exactly the plastic PrusaSlicer worked out, as the app\'s own moves', async () => {
        const { printer, shell, path } = await print(6.5, { bottomLayers: true, topLayers: true });
        const expected = shell.layers.flatMap(layer => layer.lines).reduce((sum, line) => sum + line.beadAreas.reduce((part, area, i) =>
            part + area * line.points[i].distanceTo(line.points[(i + 1) % line.points.length]), 0), 0);
        expect(plastic(path)).toBeCloseTo(expected, 3);
        path.filter(ofShell).forEach(p => expect(p.extrusion).toBeUndefined());

        const gcode = buildPrintGcode(printer, [path]);
        expect(gcode).not.toMatch(/NaN|Infinity|undefined/);
    });

    it('prints the bottom layers before the foam on them, and the top layers after the foam under them', async () => {
        const { path } = await print(6.5, { bottomLayers: true, topLayers: true });
        const at = (test: (p: PathPoint) => boolean) => path.map((p, i) => test(p) ? i : -1).filter(i => i !== -1);
        const inside = (p: PathPoint) => !p.travel && p.feature === FEATURE.solidInfill;
        const foam = at(p => !p.travel && p.feature === FEATURE.foam);
        const bottom = at(p => inside(p) && p.point.z < 1);
        const top = at(p => inside(p) && p.point.z > 6);
        expect(bottom.length).toBeGreaterThan(0);
        expect(top.length).toBeGreaterThan(0);
        expect(bottom[bottom.length - 1]).toBeLessThan(foam[0]);
        expect(top[0]).toBeGreaterThan(foam[foam.length - 1]);
    });

    it('tells the solid infill from the walls, so the preview shows them apart', async () => {
        const { path } = await print(6.5, { bottomLayers: true, topLayers: true });
        const reach = (p: PathPoint) => Math.max(Math.abs(p.point.x - 100), Math.abs(p.point.y - 100));
        const lines = path.filter(p => !p.travel);
        lines.filter(p => p.feature === FEATURE.solidInfill).forEach(p => {
            expect(featureGroupOf(p)).toBe('solid');
            expect(reach(p)).toBeLessThan(9.2);
        });
        lines.filter(p => p.feature === FEATURE.shell).forEach(p => {
            expect(featureGroupOf(p)).toBe('shell');
            expect(reach(p)).toBeGreaterThan(9.2);
        });
        // Two bottom layers and two top layers.
        const heights = new Set(lines.filter(p => p.feature === FEATURE.solidInfill).map(p => p.point.z.toFixed(1)));
        expect([...heights].sort()).toEqual(['0.1', '0.2', '6.4', '6.5']);
        // Without either there is none.
        expect((await print(6.5, {})).path.some(p => p.feature === FEATURE.solidInfill)).toBe(false);
    });

    it('keeps the foam a coil\'s radius from the inner face of the walls', async () => {
        const { path } = await print(6, {});
        const reach = Math.max(...path.filter(p => p.feature === FEATURE.foam).map(p => Math.max(Math.abs(p.point.x - 100), Math.abs(p.point.y - 100))));
        const innerFace = 9.346 - WIDTH / 2;
        expect(reach).toBeLessThanOrEqual(innerFace - coilDiameter(5, 0.4) / 2 + 0.01);
        expect(reach).toBeGreaterThan(innerFace - coilDiameter(5, 0.4) / 2 - 0.1);
    });

    it('prints the built-in walls of each object at its own layer height', () => {
        const coarse = block(3, { layerHeight: 0.2 });
        coarse.objectId = 6;
        coarse.mesh.position.x = 200;
        const path = generateFoamToolpath(fakeVisualizer(new Printer()), [block(3), coarse], { preview: false, purgeLine: false });
        const heights = (left: boolean) => new Set(path.filter(p => !p.travel && p.feature === FEATURE.shell && (p.point.x < 150) === left)
            .map(p => p.point.z.toFixed(1)));
        expect(heights(true).size).toBe(30);
        expect(heights(false).size).toBe(15);
        path.filter(p => !p.travel && p.feature === FEATURE.shell).forEach(p => expect(p.layerHeight).toBe(p.point.x < 150 ? 0.1 : 0.2));
    });

    it('refuses bottom layers as thick as a foam layer', async () => {
        await expect(print(6, { bottomLayers: true, bottomSolidLayers: 12 })).rejects.toThrow(/Bottom Solid Layers/);
    });

    it('gives the built-in walls as many lines as were asked for', () => {
        const loops = (perimeters: number) => {
            const path = generateFoamToolpath(fakeVisualizer(new Printer()), [block(3, { perimeters })], { preview: false, purgeLine: false });
            return path.filter((p, i) => p.feature === FEATURE.shell && Math.abs(p.point.z - 0.1) < 1e-3 && path[i - 1].travel).length;
        };
        expect([loops(1), loops(2), loops(3)]).toEqual([1, 2, 3]);
    });
});
