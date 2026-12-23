import type Printer from '../../printer/Printer';
import type { PathPoint } from './pathTypes';
import { DEFAULT_REGULAR_CONFIG } from './regularSlicer';
import { buildPrusaConfig, type PrusaConfig } from './prusaGcode';
import { SUPPORT_MODES, SUPPORT_STYLES, type SupportMode, type SupportStyle } from './regularPrintOptions';
import type { FoamPart, PrusaConnection } from './prusaConnection';
import { pointInPolygon, supportAreas, type LineSegment, type SupportIslandInput } from '../utils/TreeSlicer';

// ---------------------------------------------------------------------------------------------
// Supports for Foam Prints. PrusaSlicer works them out: the Foam Print's mesh is sliced with
// supports on, and only the support moves (`;TYPE:Support material` and `;TYPE:Support material
// interface`) are kept. Each layer of them is split into islands, and the foam slicer prints the
// islands with their own extruder, in turn with the foam and the walls (see
// generateFoamToolpath and buildSupportRegionTree).
// ---------------------------------------------------------------------------------------------

/** How a Foam Print is supported (`EverydayModel.supportConfig`). */
export interface FoamSupportConfig {
    /** Where supports are printed. */
    supports: SupportMode;
    /** What the supports look like. */
    supportStyle: SupportStyle;
    /** Surfaces flatter than this angle (degrees from the bed) get support; 0 lets PrusaSlicer decide. */
    supportThreshold: number;
    /** Index into `printer.extruders` of the extruder that prints the supports. */
    supportExtruder: number;
    /** Layer height (mm) the supports are sliced and printed at. */
    supportLayerHeight: number;
    /** Head speed (mm/min) of the support moves. */
    supportSpeed: number;
    /**
     * How far (mm) the supports keep from the sides of the object. Up close, the supports and the
     * walls beside them can only be built up together, a layer at a time, with a tool change
     * each time: the nozzle cannot print one next to the other once it stands taller.
     */
    supportGap: number;
}

/** No supports; switched on, they are snug, stand on the bed and are printed by the fourth extruder (PLA). */
export const DEFAULT_FOAM_SUPPORT_CONFIG: Readonly<FoamSupportConfig> = {
    supports: 'none',
    supportStyle: 'snug',
    supportThreshold: 45,
    supportExtruder: 3,
    supportLayerHeight: 0.2,
    supportSpeed: 1800,
    supportGap: 2,
};

/** One island of one layer of a Foam Print's supports, in printer coordinates. */
export type SupportIsland = SupportIslandInput;

/** Gaps between support lines up to twice this (mm) are part of one island. */
const ISLAND_CLOSING = 1.5;

/**
 * Checks a Foam Print's support settings.
 *
 * @param {Printer} printer The printer.
 * @param {FoamSupportConfig} config The settings.
 * @param {string} name What to call the object in the message.
 * @throws {Error} If a setting cannot be sliced with.
 */
export function validateFoamSupportConfig(printer: Printer, config: FoamSupportConfig, name: string): void {
    const fail = (problem: string): never => {
        throw new Error(`Supports of "${name}": ${problem}`);
    };
    if (!(SUPPORT_MODES as readonly string[]).includes(config.supports)) {
        fail(`"${config.supports}" is not a supports choice (${SUPPORT_MODES.join(', ')}).`);
    }
    if (!(SUPPORT_STYLES as readonly string[]).includes(config.supportStyle)) {
        fail(`"${config.supportStyle}" is not a support style (${SUPPORT_STYLES.join(', ')}).`);
    }
    if (!Number.isInteger(config.supportThreshold) || config.supportThreshold < 0 || config.supportThreshold > 90) {
        fail(`the overhang threshold must be a whole number of degrees from 0 to 90 (it is ${config.supportThreshold}).`);
    }
    if (!Number.isInteger(config.supportExtruder) || !printer.extruders[config.supportExtruder]) {
        fail(`extruder ${config.supportExtruder} does not exist: Printer Settings has ${printer.extruders.length} (numbered from 0).`);
    }
    const { nozzleDiameter } = printer.extruders[config.supportExtruder];
    if (!(config.supportLayerHeight > 0 && config.supportLayerHeight <= nozzleDiameter)) {
        fail(`the layer height must be more than 0 and no more than the support extruder's nozzle diameter, ${nozzleDiameter} mm (it is ${config.supportLayerHeight}).`);
    }
    if (!Number.isFinite(config.supportSpeed) || config.supportSpeed <= 0) {
        fail(`the support speed must be greater than 0 (it is ${config.supportSpeed}).`);
    }
    if (!Number.isFinite(config.supportGap) || config.supportGap < 0) {
        fail(`the support gap must be 0 or more (it is ${config.supportGap}).`);
    }
}

/**
 * The PrusaSlicer settings a Foam Print is sliced with to get its supports. The object itself is
 * sliced as cheaply as it goes (one wall, no infill), since only the supports are kept. The
 * supports touch the object from below (no contact gap): they are meant to be printed in another
 * material than the foam, which they do not stick to. To the sides they keep the support gap.
 *
 * @param {Printer} printer The printer.
 * @param {FoamSupportConfig} config The support settings. Check them with validateFoamSupportConfig first.
 * @returns {PrusaConfig} The settings.
 */
export function buildSupportPrusaConfig(printer: Printer, config: FoamSupportConfig): PrusaConfig {
    return {
        ...buildPrusaConfig(printer, {
            ...DEFAULT_REGULAR_CONFIG,
            extruder: config.supportExtruder,
            layerHeight: config.supportLayerHeight,
            firstLayerHeight: config.supportLayerHeight,
            perimeters: 1,
            infillDensity: 0,
            topBottomLayers: 0,
            brimWidth: 0,
            supports: config.supports,
            supportStyle: config.supportStyle,
            supportThreshold: config.supportThreshold,
            printSpeed: config.supportSpeed,
            firstLayerSpeed: config.supportSpeed,
            useProfileSpeeds: false,
        }),
        support_material_contact_distance: '0',
        support_material_bottom_contact_distance: '0',
        support_material_xy_spacing: String(config.supportGap),
        // Foam cannot bridge, so what PrusaSlicer takes for a bridge needs support like the rest.
        dont_support_bridges: '0',
    };
}

/** Whether a point is a move PrusaSlicer printed as part of the supports. */
function isSupportMove(point: PathPoint): boolean {
    return !point.travel && point.extrusion !== undefined && (point.feature?.startsWith('Support material') ?? false);
}

/** Retraction and unretraction commands, which do not move the head. */
const FILAMENT_ONLY = /^(G1\s+E[-\d.]|G10\b|G11\b)/i;

/** A copy of a point PrusaSlicer printed, without the tags the foam slicer sets itself. */
function copyPoint(point: PathPoint): PathPoint {
    const copy: PathPoint = { point: point.point.clone() };
    if (point.travel) copy.travel = true;
    if (point.regularSegment) copy.regularSegment = true;
    if (point.extrusion !== undefined) copy.extrusion = point.extrusion;
    if (point.speed !== undefined) copy.speed = point.speed;
    if (point.preGcode?.length) copy.preGcode = [...point.preGcode];
    if (point.feature !== undefined) copy.feature = point.feature;
    return copy;
}

/**
 * Picks the support moves out of what PrusaSlicer printed and splits each layer of them into
 * islands (see supportAreas).
 *
 * Each island's path is its moves in PrusaSlicer's order. Moves that follow each other with only
 * travel in between are kept together with that travel, retraction and wipe included: such a
 * stretch starts and ends with the filament pushed back. Between moves that do not (another
 * island, or the object, came in between) the path just travels, without retracting, and the
 * unretraction PrusaSlicer made at the start of the next stretch is left out.
 *
 * @param {PathPoint[]} path What PrusaSlicer printed (see parsePrusaGcode).
 * @param {number} lineWidth The width (mm) of a support line.
 * @returns {SupportIsland[]} The islands, lowest layer first. Empty if there are no supports.
 */
export function extractSupportIslands(path: PathPoint[], lineWidth: number): SupportIsland[] {
    // The support moves of each layer, by the height they are printed at.
    const layers = new Map<number, number[]>();
    path.forEach((point, i) => {
        if (!isSupportMove(point)) return;
        const key = Math.round(point.point.z * 10000);
        const list = layers.get(key);
        if (list) list.push(i); else layers.set(key, [i]);
    });
    const keys = [...layers.keys()].sort((a, b) => a - b);
    const startOf = (i: number) => (i > 0 ? path[i - 1] : path[i]).point;

    const islands: SupportIsland[] = [];
    let previousZ = 0;
    for (const key of keys) {
        const indices = layers.get(key)!;
        const z = path[indices[0]].point.z;
        const lines: LineSegment[] = indices.map(i => ({ start: startOf(i), end: path[i].point }));
        const areas = supportAreas(lines, lineWidth / 2, ISLAND_CLOSING, z);
        if (!areas.length) continue;

        // Which island each move is in: the one its middle is in, or else the nearest.
        const islandOf = (i: number): number => {
            const middle = startOf(i).clone().add(path[i].point).multiplyScalar(0.5);
            const inside = areas.findIndex(area => pointInPolygon(middle, area.outer));
            if (inside !== -1) return inside;
            let best = 0;
            let bestDistance = Infinity;
            areas.forEach((area, a) => {
                for (const p of area.outer) {
                    const d = Math.hypot(p.x - middle.x, p.y - middle.y);
                    if (d < bestDistance) {
                        bestDistance = d;
                        best = a;
                    }
                }
            });
            return best;
        };

        const paths: PathPoint[][] = areas.map(() => []);
        let last = -1;
        let lastIsland = -1;
        for (const i of indices) {
            const island = islandOf(i);
            const joined = last !== -1 && island === lastIsland && path.slice(last + 1, i).every(p => p.travel);
            const target = paths[island];
            if (joined) {
                for (let k = last + 1; k <= i; k++) target.push(copyPoint(path[k]));
            } else {
                target.push({ point: startOf(i).clone(), travel: true });
                const first = copyPoint(path[i]);
                const kept = first.preGcode?.filter(line => !FILAMENT_ONLY.test(line));
                if (kept?.length) first.preGcode = kept;
                else delete first.preGcode;
                target.push(first);
            }
            last = i;
            lastIsland = island;
        }

        const thickness = z - previousZ > 1e-6 ? z - previousZ : lineWidth / 2;
        areas.forEach((area, a) => {
            if (paths[a].length) islands.push({ z, thickness, area, path: paths[a] });
        });
        previousZ = z;
    }
    return islands;
}

/** A Foam Print to work out supports for. */
export interface FoamSupportPart extends FoamPart {
    config: FoamSupportConfig;
}

/**
 * Has PrusaSlicer work out the supports of every Foam Print that asks for them. Each object is
 * sliced on its own.
 *
 * @param {PrusaConnection} prusa The connection to PrusaSlicer. An object with nothing to support
 *                                gets a note.
 * @param {FoamSupportPart[]} parts The Foam Prints. Those with supports off are skipped.
 * @param {ReadonlyMap<number, PathPoint[]>} [shared] What PrusaSlicer already printed for some of
 *                                them, by object id (see PrusaConnection.foamPrints).
 * @returns {Promise<Map<number, SupportIsland[]>>} Each object's islands, in printer coordinates, by object id.
 * @throws {Error} If a support setting is invalid, or PrusaSlicer fails.
 */
export async function sliceFoamSupports(prusa: PrusaConnection, parts: FoamSupportPart[], shared?: ReadonlyMap<number, PathPoint[]>): Promise<Map<number, SupportIsland[]>> {
    const { printer } = prusa;
    const result = new Map<number, SupportIsland[]>();
    const wanted = parts.filter(part => part.config.supports !== 'none');
    wanted.forEach(part => validateFoamSupportConfig(printer, part.config, part.name));

    for (const part of wanted) {
        const { supportExtruder } = part.config;
        const path = shared?.get(part.objectId) ?? await prusa.slice(part, buildSupportPrusaConfig(printer, part.config), supportExtruder);
        const islands = extractSupportIslands(path, printer.extruders[supportExtruder].nozzleDiameter);
        if (!islands.length) {
            prusa.notes.push(`PrusaSlicer found nothing to support under “${part.name}”, so it is printed without supports.`);
        }
        result.set(part.objectId, islands);
    }
    return result;
}
