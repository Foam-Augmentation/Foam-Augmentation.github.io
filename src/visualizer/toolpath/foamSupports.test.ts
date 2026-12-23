import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import Printer from '../../printer/Printer';
import type Visualizer from '../Visualizer';
import type { EverydayModel, ToolpathConfig } from '../types/modelTypes';
import type { PathPoint } from './pathTypes';
import { parsePrusaGcode } from './prusaGcode';
import type { PrusaSliceRequest, PrusaSlicerBridge } from './prusaSlicer';
import { PrusaConnection } from './prusaConnection';
import { DEFAULT_REGULAR_CONFIG } from './regularSlicer';
import { generateFoamToolpath } from './generateFoamToolpath';
import { buildPrintGcode } from './buildGcode';
import {
    DEFAULT_FOAM_SUPPORT_CONFIG,
    buildSupportPrusaConfig,
    extractSupportIslands,
    validateFoamSupportConfig,
    type FoamSupportConfig,
} from './foamSupports';

/** What PrusaSlicer writes for one layer: two support islands with a wall of the object between them. */
const LAYER_GCODE = `
;LAYER_CHANGE
;Z:0.2
G1 E-.8 F2100
G1 Z1 F720
G1 X10 Y10 F18000
G1 Z.2 F720
G1 E.8 F1500
M204 P500
;TYPE:Support material
G1 F2400
G1 X20 Y10 E.4
G1 X20 Y12 E.08
G1 E-.2 F2100
G1 X20 Y14 E-.6 F14400
G1 X10 Y14 F18000
G1 E.8 F1500
G1 X20 Y14 E.4
;TYPE:External perimeter
G1 X40 Y10 F18000
G1 X45 Y10 E.2
G1 E-.8 F2100
G1 X60 Y10 F18000
G1 E.8 F1500
;TYPE:Support material interface
G1 X70 Y10 E.4
G1 X70 Y12 E.08
`;

/** Sums the filament a path pushes and pulls without printing: retractions, wipes and unretractions. */
function netRetraction(path: PathPoint[]): number {
    let total = 0;
    for (const point of path) {
        for (const line of point.preGcode ?? []) {
            const match = /^G1\s+E([-\d.]+)/.exec(line);
            if (match) total += Number(match[1]);
        }
        if (point.travel && point.extrusion !== undefined) total += point.extrusion;
    }
    return total;
}

describe('extractSupportIslands', () => {
    const path = parsePrusaGcode(LAYER_GCODE, { extruder: 1 });
    const islands = extractSupportIslands(path, 0.4);

    it('keeps the support moves only, split into the islands of the layer', () => {
        expect(islands).toHaveLength(2);
        islands.forEach(island => {
            expect(island.z).toBeCloseTo(0.2, 6);
            expect(island.thickness).toBeCloseTo(0.2, 6);
            island.path.filter(p => !p.travel).forEach(p => expect(p.feature).toMatch(/^Support material/));
        });
        const features = islands.flatMap(island => island.path.filter(p => !p.travel).map(p => p.feature));
        expect(features).not.toContain('External perimeter');
        expect(features.filter(f => f === 'Support material')).toHaveLength(3);
        expect(features.filter(f => f === 'Support material interface')).toHaveLength(2);
    });

    it('starts every island with a travel to where it prints, and leaves the filament where it found it', () => {
        islands.forEach(island => {
            expect(island.path[0].travel).toBe(true);
            expect(island.path[0].extrusion).toBeUndefined();
            expect(netRetraction(island.path)).toBeCloseTo(0, 6);
        });
        const first = islands.find(island => island.path[1].point.x === 20)!;
        // The retraction and wipe between its two stretches are kept, with the unretraction after them.
        expect(first.path.some(p => p.travel && (p.extrusion ?? 0) < 0)).toBe(true);
        expect(first.path[0].point.toArray()).toEqual([10, 10, 0.2]);
    });

    it('covers each island\'s lines with its area', () => {
        const left = islands.find(island => island.path[1].point.x === 20)!;
        const xs = left.area.outer.map(p => p.x);
        expect(Math.min(...xs)).toBeLessThan(10);
        expect(Math.max(...xs)).toBeGreaterThan(20);
        expect(Math.max(...xs)).toBeLessThan(40);
    });

    it('finds nothing in a file without supports', () => {
        expect(extractSupportIslands(parsePrusaGcode(';TYPE:Perimeter\nG1 X0 Y0 Z.2\nG1 X5 Y0 E.2\n', { extruder: 0 }), 0.4)).toEqual([]);
    });
});

describe('support settings', () => {
    const on: FoamSupportConfig = { ...DEFAULT_FOAM_SUPPORT_CONFIG, supports: 'buildplate', supportStyle: 'grid', supportThreshold: 30 };

    it('slices with supports on, touching the object, at the layer height asked for', () => {
        const printer = new Printer();
        printer.extruders[3].nozzleDiameter = 0.6;
        expect(buildSupportPrusaConfig(printer, { ...on, supportLayerHeight: 0.3 })).toMatchObject({
            support_material: '1',
            support_material_buildplate_only: '1',
            support_material_style: 'grid',
            support_material_threshold: '30',
            support_material_contact_distance: '0',
            support_material_xy_spacing: '2',
            nozzle_diameter: '0.6',
            layer_height: '0.3',
            // Foam cannot bridge.
            dont_support_bridges: '0',
        });
    });

    it('prints the supports with the fourth extruder, the PLA one, by default', () => {
        expect(DEFAULT_FOAM_SUPPORT_CONFIG.supportExtruder).toBe(3);
        expect(new Printer().extruders[3].filamentDensity).toBe(1.24);
    });

    it('refuses an extruder the printer does not have', () => {
        const printer = new Printer();
        expect(() => validateFoamSupportConfig(printer, { ...on, supportExtruder: 7 }, 'arch')).toThrow(/extruder 7/);
        expect(() => validateFoamSupportConfig(printer, { ...on, supportGap: -1 }, 'arch')).toThrow(/gap/);
        expect(() => validateFoamSupportConfig(printer, { ...on, supportLayerHeight: 0.5 }, 'arch')).toThrow(/layer height/);
        expect(() => validateFoamSupportConfig(printer, on, 'arch')).not.toThrow();
    });
});

/** A desktop-app bridge that answers every slice with the same G-code, and keeps the requests. */
function fakeBridge(gcode: string): PrusaSlicerBridge & { requests: PrusaSliceRequest[] } {
    const requests: PrusaSliceRequest[] = [];
    return {
        requests,
        status: async () => ({ available: true }),
        slice: async (request) => {
            requests.push(request);
            return { gcode };
        },
    };
}

describe('PrusaConnection.supports', () => {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(10, 10, 10));
    const part = (objectId: number, config: Partial<FoamSupportConfig>) => ({
        mesh, offset: new THREE.Vector3(), name: `part ${objectId}`, objectId,
        config: { ...DEFAULT_FOAM_SUPPORT_CONFIG, ...config },
    });

    it('slices the objects that ask for supports, one at a time', async () => {
        const bridge = fakeBridge(LAYER_GCODE);
        const result = await new PrusaConnection(new Printer(), bridge).supports([part(1, { supports: 'everywhere' }), part(2, {})]);
        expect(bridge.requests).toHaveLength(1);
        expect(bridge.requests[0].ini).toContain('support_material_buildplate_only = 0');
        expect([...result.keys()]).toEqual([1]);
        expect(result.get(1)).toHaveLength(2);
    });

    it('says so when there is nothing to support', async () => {
        const prusa = new PrusaConnection(new Printer(), fakeBridge(''));
        const result = await prusa.supports([part(1, { supports: 'buildplate' })]);
        expect(result.get(1)).toEqual([]);
        expect(prusa.notes).toHaveLength(1);
    });
});

// ---------------------------------------------------------------------------------------------
// Printing the supports with a Foam Print.
// ---------------------------------------------------------------------------------------------

function toolpathConfig(overrides: Partial<ToolpathConfig> = {}): ToolpathConfig {
    return {
        deltaZ: 1.7, hStar: 6, hStarEnd: 6, vStar: 0.15, vStarEnd: 0.15, deltaL: 1.7, deltaLEnd: 1.7,
        senseDeltaZ: 1.7, senseHStar: 6, senseHStarEnd: 6, senseVStar: 0.15, SenseVStarEnd: 0.15,
        senseDeltaL: 1.7, senseDeltaLEnd: 1.7,
        gridSize: 4, initialFoamLayerCount: 0, middleSenseLayerCount: 0, finalFoamLayerCount: 0,
        edot: 50, senseEdot: 50, bumpSpacingX: 10, bumpSpacingY: 10, bumpScale: 1, generateBumps: false,
        curveAugment: false, steepnessThreshold: 60, flatLayerZOffset: 3, additionalCurveLayers: 0,
        ...overrides,
    };
}

/** A 20 x 20 x 6 mm Foam Print block that floats 4 mm above the bed at (100, 100). */
function floatingBlock(): EverydayModel {
    const geometry = new THREE.BoxGeometry(20, 20, 6).translate(0, 0, 7);
    const mesh = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial());
    mesh.position.set(100, 100, 0);
    return {
        objectId: 5,
        kind: 'foam',
        regularConfig: { ...DEFAULT_REGULAR_CONFIG },
        supportConfig: { ...DEFAULT_FOAM_SUPPORT_CONFIG, supports: 'buildplate', supportExtruder: 1 },
        name: 'floating block',
        mesh,
        geometry,
        transformType: 'move',
        transformX: { x: 0 }, transformY: { y: 0 }, transformZ: { z: 0 },
        gradient: { width: 1, height: 1, sampleColor: () => ({ r: 255, g: 255, b: 255, a: 255 }) },
        toolpathConfig: toolpathConfig(),
        initialConfig: toolpathConfig(),
        initialOffset: 0,
    };
}

/** What PrusaSlicer would print under the block: a 20 mm square column of lines 2 mm apart, up to its bottom. */
function columnGcode(): string {
    const lines: string[] = [];
    for (let layer = 1; layer <= 20; layer++) {
        const z = (layer * 0.2).toFixed(1);
        lines.push(';LAYER_CHANGE', `G1 X90 Y90 Z${z} F18000`, ';TYPE:Support material');
        for (let y = 90; y <= 110; y += 2) {
            const x = (y - 90) % 4 === 0 ? 110 : 90;
            lines.push(`G1 X${(y - 90) % 4 === 0 ? 90 : 110} Y${y} E.02`, `G1 X${x} Y${y} E.8`);
        }
    }
    return lines.join('\n');
}

/** Just enough of a Visualizer for the toolpath generators: a scene to draw into and a printer. */
function fakeVisualizer(printer: Printer): Visualizer {
    return { scene: new THREE.Scene(), printer, config: {} } as unknown as Visualizer;
}

describe('a Foam Print with supports', () => {
    const printer = new Printer();
    const model = floatingBlock();
    const islands = extractSupportIslands(parsePrusaGcode(columnGcode(), { extruder: 1 }), 0.4);
    const toolpath = generateFoamToolpath(fakeVisualizer(printer), [model], { preview: false, supports: new Map([[5, islands]]) });
    const isSupport = (p: PathPoint) => !p.travel && (p.feature?.startsWith('Support material') ?? false);
    const isObject = (p: PathPoint) => !p.travel && p.role === undefined && !isSupport(p);

    it('prints every support move with the support extruder, as PrusaSlicer worked it out', () => {
        const printed = toolpath.filter(isSupport);
        const expected = islands.flatMap(island => island.path.filter(p => !p.travel));
        expect(printed).toHaveLength(expected.length);
        printed.forEach((p, i) => {
            expect(p.extruder).toBe(1);
            expect(p.objectId).toBe(5);
            expect(p.extrusion).toBe(expected[i].extrusion);
        });
        expect(Math.max(...printed.map(p => p.point.z))).toBeCloseTo(4, 6);
    });

    it('finishes the supports under the block before the block itself', () => {
        const lastSupport = toolpath.map(isSupport).lastIndexOf(true);
        const firstObject = toolpath.findIndex(isObject);
        expect(firstObject).toBeGreaterThan(lastSupport);
        toolpath.filter(isObject).forEach(p => expect(p.extruder).toBe(0));
    });

    it('builds the purge tower for the tool changes, and writes a printable file', () => {
        expect(toolpath.some(p => p.role === 'purgeTower')).toBe(true);
        const gcode = buildPrintGcode(printer, [toolpath]);
        expect(gcode).not.toMatch(/NaN|Infinity|undefined/);
        expect(gcode).toMatch(/^T1\b/m);
    });

    it('prints no supports and no purge tower without supports', () => {
        const plain = generateFoamToolpath(fakeVisualizer(new Printer()), [floatingBlock()], { preview: false });
        expect(plain.some(isSupport)).toBe(false);
        expect(plain.some(p => p.role === 'purgeTower')).toBe(false);
    });
});
