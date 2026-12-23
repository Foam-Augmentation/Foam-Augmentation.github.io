import * as THREE from 'three';
import type Printer from '../../printer/Printer';
import type { PathPoint } from './pathTypes';
import { DEFAULT_REGULAR_CONFIG } from './regularSlicer';
import { buildPrusaConfig, type PrusaConfig } from './prusaGcode';
import type { FoamPart, PrusaConnection } from './prusaConnection';
import type { ShellSlice, ShellSliceLayer } from '../utils/shellRegions';

// ---------------------------------------------------------------------------------------------
// The shell of a Foam Print: its walls, bottom layers and top layers. PrusaSlicer works them out: the Foam
// Print's mesh is sliced as a hollow part, and its walls and solid layers are kept as lines, each
// with the width and the amount of plastic PrusaSlicer gave it (its Arachne walls vary both).
// They become the shell regions of the foam slicer (see shellRegions.ts), which fits the foam
// inside them and prints the two in turn, with its own speeds and moves in between.
// ---------------------------------------------------------------------------------------------

/** What a Foam Print is closed in with (`EverydayModel.shellConfig`). */
export interface FoamShellConfig {
    /** Layer height (mm) the walls, bottom layers and top layers are sliced and printed at. */
    layerHeight: number;
    /** How many loops the walls have. */
    perimeters: number;
    /** Whether surfaces that face down get solid layers, the one on the bed included. */
    bottomLayers: boolean;
    /** How many bottom solid layers are printed. */
    bottomSolidLayers: number;
    /** Whether surfaces that face up get solid layers. */
    topLayers: boolean;
    /** How many top solid layers are printed. */
    topSolidLayers: number;
}

/** Two wall loops, as Foam Prints always had. Bottom layers are on and top layers off, two of each. */
export const DEFAULT_FOAM_SHELL_CONFIG: Readonly<FoamShellConfig> = {
    layerHeight: 0.1,
    perimeters: 2,
    bottomLayers: true,
    bottomSolidLayers: 2,
    topLayers: false,
    topSolidLayers: 2,
};

/** The width of a shell line, in nozzle diameters: what PrusaSlicer itself picks for a wall. */
const LINE_WIDTH_RATIO = 1.125;
/** Moves shorter than this (mm) feed so little filament that G-code's rounding hides how wide they are. */
const SHORT_MOVE = 0.1;
/** What PrusaSlicer calls the lines of a wall. */
const WALL_FEATURES = new Set(['External perimeter', 'Perimeter', 'Overhang perimeter', 'Thin wall', 'Gap fill']);
/** What PrusaSlicer calls the lines of a bottom or top layer. */
const SOLID_FEATURES = new Set(['Solid infill', 'Top solid infill', 'Bridge infill']);

/**
 * Checks a Foam Print's shell settings.
 *
 * @param {Printer} printer The printer.
 * @param {FoamShellConfig} config The settings.
 * @param {string} name What to call the object in the message.
 * @throws {Error} If a setting cannot be sliced with.
 */
export function validateFoamShellConfig(printer: Printer, config: FoamShellConfig, name: string): void {
    const { nozzleDiameter } = printer.extruders[0];
    if (!(config.layerHeight > 0 && config.layerHeight <= nozzleDiameter)) {
        throw new Error(`Shell of "${name}": the layer height must be more than 0 and no more than the nozzle diameter, ${nozzleDiameter} mm (it is ${config.layerHeight}).`);
    }
    for (const [value, what] of [
        [config.perimeters, 'number of wall loops'],
        [config.bottomSolidLayers, 'number of bottom solid layers'],
        [config.topSolidLayers, 'number of top solid layers'],
    ] as const) {
        if (!Number.isInteger(value) || value < 1) {
            throw new Error(`Shell of "${name}": the ${what} must be a whole number of 1 or more (it is ${value}).`);
        }
    }
}

/**
 * The width (mm) of an ordinary line of a shell PrusaSlicer works out.
 *
 * @param {Printer} printer The printer. The first extruder prints the shell.
 * @returns {number} The width.
 */
export function shellLineWidth(printer: Printer): number {
    return Math.round(printer.extruders[0].nozzleDiameter * LINE_WIDTH_RATIO * 1000) / 1000;
}

/**
 * The PrusaSlicer settings a Foam Print is sliced with to get its shell.
 *
 * @param {Printer} printer The printer.
 * @param {FoamShellConfig} config The shell settings. Check them with validateFoamShellConfig first.
 * @returns {PrusaConfig} The settings.
 */
export function buildShellPrusaConfig(printer: Printer, config: FoamShellConfig): PrusaConfig {
    return {
        ...buildPrusaConfig(printer, {
            ...DEFAULT_REGULAR_CONFIG,
            extruder: 0,
            layerHeight: config.layerHeight,
            firstLayerHeight: config.layerHeight,
            brimWidth: 0,
            supports: 'none',
            useProfileSpeeds: true,
        }),
        ...shellSettings(printer, config),
    };
}

/**
 * The settings that make PrusaSlicer print a shell: a hollow part with exactly the wall loops and
 * solid layers asked for, and Arachne walls. Whatever a profile could do to add, widen or move
 * lines is switched off, since the foam is fitted around them. None of them touches supports, so
 * they can go on top of the settings supports are sliced with (see buildSharedPrusaConfig).
 *
 * @param {Printer} printer The printer.
 * @param {FoamShellConfig} config The shell settings. Check them with validateFoamShellConfig first.
 * @returns {PrusaConfig} The settings.
 */
export function shellSettings(printer: Printer, config: FoamShellConfig): PrusaConfig {
    const width = String(shellLineWidth(printer));
    return {
        perimeters: String(config.perimeters),
        fill_density: '0%',
        top_solid_layers: String(config.topLayers ? config.topSolidLayers : 0),
        bottom_solid_layers: String(config.bottomLayers ? config.bottomSolidLayers : 0),
        perimeter_generator: 'arachne',
        // PrusaSlicer's first layer is twice the layer height wide by default: half a line, here.
        // (extrusion_width is left alone: supports would take their width from it.)
        first_layer_extrusion_width: width,
        perimeter_extrusion_width: width,
        external_perimeter_extrusion_width: width,
        infill_extrusion_width: width,
        solid_infill_extrusion_width: width,
        top_infill_extrusion_width: width,
        // PrusaSlicer's own default: solid lines behind the walls of a shallow slope, which would
        // otherwise be thinner than the bottom or top layers asked for. It adds none where they are off.
        ensure_vertical_shell_thickness: 'enabled',
        // No lines or layers beyond the ones asked for.
        extra_perimeters: '0',
        extra_perimeters_on_overhangs: '0',
        only_one_perimeter_first_layer: '0',
        top_one_perimeter_type: 'none',
        top_solid_min_thickness: '0',
        bottom_solid_min_thickness: '0',
        solid_infill_below_area: '0',
        solid_infill_every_layers: '0',
        interface_shells: '0',
        raft_layers: '0',
        ironing: '0',
        spiral_vase: '0',
        fuzzy_skin: 'none',
        // Every line as thick as its layer, bridges and overhangs too.
        thick_bridges: '0',
        overhangs: '0',
        // The outline as it is in the model.
        elefant_foot_compensation: '0',
        xy_size_compensation: '0',
        // Loops that end where they start.
        seam_gap_distance: '0',
        scarf_seam_placement: 'nowhere',
    };
}

/**
 * Picks the shell out of what PrusaSlicer printed: every wall and solid line, with the width and
 * cross-section each of its moves was printed at. The moves between them, retraction and speeds
 * are left out: the foam slicer makes its own.
 *
 * @param {PathPoint[]} path What PrusaSlicer printed (see parsePrusaGcode).
 * @param {object} options
 * @param {number} options.filamentDiameter The filament diameter (mm) the path was worked out for.
 * @param {number} options.layerHeight The layer height (mm) it was sliced at.
 * @param {number} options.lineWidth The width (mm) of an ordinary line.
 * @param {THREE.Vector3} [options.origin] Taken away from every x and y: where the part sits on the bed.
 * @returns {ShellSliceLayer[]} The layers, lowest first. Empty if nothing is printed.
 */
export function extractShellLayers(
    path: PathPoint[],
    options: { filamentDiameter: number; layerHeight: number; lineWidth: number; origin?: THREE.Vector3 },
): ShellSliceLayer[] {
    const { layerHeight, lineWidth } = options;
    const filamentArea = Math.PI * (options.filamentDiameter / 2) ** 2;
    const dx = options.origin?.x ?? 0;
    const dy = options.origin?.y ?? 0;
    // A printed line is a rectangle with half a circle at either side, all as high as its layer.
    const rounding = layerHeight * (1 - Math.PI / 4);
    const fullArea = layerHeight * (lineWidth - rounding);

    const layers = new Map<number, ShellSliceLayer>();
    let points: THREE.Vector3[] = [];
    let areas: number[] = [];
    let feature: string | undefined;

    const finishLine = () => {
        const top = points[0]?.z;
        if (areas.length && top !== undefined) {
            // A move too short to tell takes after the one before it, or the first one that is not.
            let known = areas.find(area => Number.isFinite(area)) ?? fullArea;
            const beadAreas = areas.map(area => (known = Number.isFinite(area) ? area : known));
            const corners = points;
            const first = corners[0], last = corners[corners.length - 1];
            // PrusaSlicer stops a loop a little short of where it started. Two moves cannot be one.
            const closed = areas.length >= 3 && Math.hypot(first.x - last.x, first.y - last.y) < lineWidth / 2;
            if (closed) {
                if (Math.hypot(first.x - last.x, first.y - last.y) < 0.002) corners.pop();
                else beadAreas.push(beadAreas[beadAreas.length - 1]);
            }
            const key = Math.round(top * 1000);
            const layer = layers.get(key) ?? { top, lines: [] };
            layers.set(key, layer);
            layer.lines.push({
                points: corners,
                closed,
                widths: beadAreas.map(area => area / layerHeight + rounding),
                beadAreas,
                solid: SOLID_FEATURES.has(feature!),
            });
        }
        points = [];
        areas = [];
    };

    path.forEach((point, i) => {
        const printed = i > 0 && point.regularSegment && point.extrusion !== undefined
            && point.feature !== undefined && (WALL_FEATURES.has(point.feature) || SOLID_FEATURES.has(point.feature));
        if (!printed) {
            finishLine();
            return;
        }
        if (point.feature !== feature) finishLine();
        feature = point.feature;
        const from = path[i - 1].point;
        const length = Math.hypot(point.point.x - from.x, point.point.y - from.y);
        if (length < 1e-6) return;
        if (!points.length) points.push(new THREE.Vector3(from.x - dx, from.y - dy, point.point.z));
        points.push(new THREE.Vector3(point.point.x - dx, point.point.y - dy, point.point.z));
        areas.push(
            // PrusaSlicer lays the lowest top layer as thick strands hung over an empty
            // inside. Here there is foam under it, so it is an ordinary layer.
            feature === 'Bridge infill' ? fullArea
                : length < SHORT_MOVE ? NaN
                : point.extrusion! * filamentArea / length);
    });
    finishLine();
    return [...layers.values()].sort((a, b) => a.top - b.top);
}

/** A Foam Print to work out the shell of. */
export interface FoamShellPart extends FoamPart {
    config: FoamShellConfig;
}

/**
 * Has PrusaSlicer work out the shell of every Foam Print. Each object is sliced on its own.
 *
 * @param {PrusaConnection} prusa The connection to PrusaSlicer. An object PrusaSlicer finds nothing
 *                                to print in gets a note.
 * @param {FoamShellPart[]} parts The Foam Prints.
 * @param {ReadonlyMap<number, PathPoint[]>} [shared] What PrusaSlicer already printed for some of
 *                                them, by object id (see PrusaConnection.foamPrints).
 * @returns {Promise<Map<number, ShellSlice>>} Each object's shell, relative to where the object
 *          sits, by object id. An object without any has none.
 * @throws {Error} If a shell setting is invalid, or PrusaSlicer fails.
 */
export async function sliceFoamShells(prusa: PrusaConnection, parts: FoamShellPart[], shared?: ReadonlyMap<number, PathPoint[]>): Promise<Map<number, ShellSlice>> {
    const { printer } = prusa;
    parts.forEach(part => validateFoamShellConfig(printer, part.config, part.name));

    const result = new Map<number, ShellSlice>();
    const lineWidth = shellLineWidth(printer);
    for (const part of parts) {
        const { layerHeight } = part.config;
        // PrusaSlicer prints a part from the bed up, so it is given the part standing on it. The
        // heights it gives back are then heights above the bottom of the part.
        part.mesh.geometry.computeBoundingBox();
        const offset = new THREE.Vector3(part.offset.x, part.offset.y, -part.mesh.geometry.boundingBox!.min.z);
        const path = shared?.get(part.objectId) ?? await prusa.slice({ ...part, offset }, buildShellPrusaConfig(printer, part.config), 0);
        const layers = extractShellLayers(path, {
            filamentDiameter: printer.diameter_filament, layerHeight, lineWidth, origin: part.offset,
        });
        if (!layers.length) {
            prusa.notes.push(`PrusaSlicer found no walls to print around “${part.name}”, so the built-in slicer made them.`);
            continue;
        }
        result.set(part.objectId, {
            layers,
            layerHeight,
            lineWidth,
            bottomSolidLayers: part.config.bottomLayers ? part.config.bottomSolidLayers : 0,
            topSolidLayers: part.config.topLayers ? part.config.topSolidLayers : 0,
        });
    }
    return result;
}
