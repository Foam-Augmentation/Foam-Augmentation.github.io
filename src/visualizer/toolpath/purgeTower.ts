import * as THREE from 'three';
import type Printer from '../../printer/Printer';
import type { PathPoint } from './pathTypes';
import {
    PURGE_TOWER_POINT_SPACING,
    PURGE_TOWER_PURGE_LENGTH,
    PURGE_TOWER_WALL_LINES,
    PURGE_TOWER_WIPE_LENGTH,
    PURGE_TOWER_WIPE_SPEED,
    TOOLCHANGE_CROSSING_SPEED,
    TRAVEL_CLEARANCE,
} from './toolpathConstants';

/**
 * Where the purge tower stands and how it is built. Derived from the printer, so the tower
 * follows the bed size and the nozzle instead of assuming one particular machine.
 */
export interface PurgeTowerSpec {
    /** Center of the tower on the bed. */
    center: THREE.Vector2;
    /** Outer radius of the tower (mm). */
    radius: number;
    /** Height of one tower layer (mm). */
    layerHeight: number;
    /** How far apart the turns of the spiral are (mm) for each extruder: about one extrusion width. */
    lineSpacings: number[];
}

/**
 * Reads the purge tower's position and dimensions off the printer.
 *
 * @param {Printer} printer The printer the tower is printed on.
 * @returns {PurgeTowerSpec} The tower's position and dimensions.
 */
export function makePurgeTowerSpec(printer: Printer): PurgeTowerSpec {
    return {
        center: printer.purgeTowerCenter(),
        radius: printer.purgeTowerRadius,
        layerHeight: printer.regularLayerHeight(0),
        lineSpacings: printer.extruders.map(extruder => extruder.nozzleDiameter),
    };
}

/**
 * Throws a readable error for a tower dimension that has to be positive; zero would make the
 * spiral loop forever.
 */
function assertPositive(value: number, name: string): void {
    if (!Number.isFinite(value) || value <= 0) {
        throw new Error(`${name} must be greater than 0 (it is ${value}).`);
    }
}

/**
 * Generates one layer of the purge tower, as a single Archimedean spiral winding from the rim inwards
 * over a fixed number of turns. The tower is hollow: the spiral stops at an inner radius, leaving the
 * middle empty, so the layer is a thick ring (PURGE_TOWER_WALL_LINES beads wide) rather than a filled disc.
 * Being one unbroken curve with no corners, the head holds its speed across the whole layer.
 *
 * @param {number} extruder The extruder printing this layer. Set on every point.
 * @param {number} z The height to print the layer at.
 * @param {PurgeTowerSpec} tower Where the tower stands and how it is built.
 * @returns {PathPoint[]} The layer's toolpath. Its first point is a travel out to the spiral's start.
 */
export function purgeTowerLayer(extruder: number, z: number, tower: PurgeTowerSpec): PathPoint[] {
    const toolpath: PathPoint[] = [];
    const lineSpacing = tower.lineSpacings[extruder] ?? tower.lineSpacings[0];
    assertPositive(lineSpacing, 'Purge tower line spacing (nozzle diameter)');
    assertPositive(tower.radius, 'Purge tower radius');

    // The spiral stops once it has wound in by the wall thickness. The floor of one line spacing
    // keeps a thick wall setting from winding past the centre on a small tower.
    const innerRadius = Math.max(lineSpacing, tower.radius - PURGE_TOWER_WALL_LINES * lineSpacing);

    let theta = 0;
    let radius = tower.radius;

    while (radius > innerRadius) {
        toolpath.push({
            point: new THREE.Vector3(
                tower.center.x + radius * Math.cos(theta),
                tower.center.y + radius * Math.sin(theta),
                z,
            ),
            extruder: extruder,
            regularSegment: true,
            role: 'purgeTower',
            layerHeight: tower.layerHeight,
        });

        // Stepped along the curve rather than by a fixed angle, so chords stay about the same length.
        theta += PURGE_TOWER_POINT_SPACING / Math.max(radius, lineSpacing);
        radius = tower.radius - (lineSpacing * theta) / (Math.PI * 2);
    }

    // The first point is only how the head gets out to the rim, so nothing is extruded reaching it.
    if (toolpath.length) {
        toolpath[0].travel = true;
        toolpath[0].regularSegment = false;
    }

    return toolpath;
}

/**
 * The tower layers one tool change purges: enough of them, stacked on top of the tower, for the
 * incoming tool to push out {@link PURGE_TOWER_PURGE_LENGTH} of filament.
 *
 * @param {Printer} printer The printer, for the bead and filament sizes.
 * @param {number} extruder The incoming tool.
 * @param {number} fromHeight How tall the tower already is (mm).
 * @param {PurgeTowerSpec} tower Where the tower stands and how it is built.
 * @returns {{ path: PathPoint[], height: number }} The layers' toolpath, and the tower's new height.
 */
export function purgeLayers(printer: Printer, extruder: number, fromHeight: number, tower: PurgeTowerSpec): { path: PathPoint[], height: number } {
    assertPositive(tower.layerHeight, 'Purge tower layer height');
    const tool = printer.requireExtruder(extruder);
    const probe = purgeTowerLayer(extruder, 0, tower);
    let ringLength = 0;
    for (let i = 1; i < probe.length; i++) ringLength += probe[i].point.distanceTo(probe[i - 1].point);
    // The same bead the G-code writer extrudes for a regular segment (see extrudeRegularSegment).
    const layerVolume = ringLength * tool.dieSwelling * tool.nozzleDiameter * tower.layerHeight;
    const purgeVolume = PURGE_TOWER_PURGE_LENGTH * Math.PI * (printer.diameter_filament / 2) ** 2;
    const layers = layerVolume > 0 ? Math.max(1, Math.ceil(purgeVolume / layerVolume)) : 1;

    const path: PathPoint[] = [];
    for (let i = 1; i <= layers; i++) {
        for (const point of purgeTowerLayer(extruder, fromHeight + i * tower.layerHeight, tower)) path.push(point);
    }
    return { path, height: fromHeight + layers * tower.layerHeight };
}

/**
 * The way back over the end of a purge, for the wipe: from its last point backwards along what it
 * just laid, for {@link PURGE_TOWER_WIPE_LENGTH} or as much of the purge as there is.
 *
 * @param {PathPoint[]} purge The purge's toolpath.
 * @returns {THREE.Vector3[]} The points of the wipe, after the last point of the purge.
 */
function wipeBack(purge: PathPoint[]): THREE.Vector3[] {
    const points: THREE.Vector3[] = [];
    let length = 0;
    for (let i = purge.length - 2; i >= 0 && length < PURGE_TOWER_WIPE_LENGTH; i--) {
        length += purge[i].point.distanceTo(purge[i + 1].point);
        points.push(purge[i].point.clone());
    }
    return points;
}

/**
 * Purges the incoming tool on the purge tower at every tool change of a finished toolpath.
 *
 * Only for a tower placed next to the objects, clear of the print head (see placePurgeTower):
 * then the tower only grows when a tool changes, and the nozzle may go down to a tower lower than
 * the print. A tower in the corner of the bed (no room next to the objects) is built alongside
 * the print by the foam slicer instead, layer for layer, and this does nothing.
 *
 * At each tool change the head, still holding the old tool, rises straight up to
 * {@link TRAVEL_CLEARANCE} above everything printed so far, the tower included. The new tool is
 * picked there (the G-code writer parks and picks at that height too), crosses to above the tower,
 * goes straight down and purges. Then it pulls the filament back by its `Purge Retract`, wipes
 * back over the end of the purge so a string breaks on the tower, rises straight up again,
 * crosses to above where printing carries on, goes straight down to it and pushes the filament
 * back out there. All of it but the purge and the wipe runs at {@link TOOLCHANGE_CROSSING_SPEED},
 * so the hot tool has little time to ooze.
 *
 * @param {Printer} printer The printer, for the tower and the machine's height.
 * @param {PathPoint[]} toolpath The whole print, in order. It is not modified.
 * @returns {PathPoint[]} The toolpath with the purges in it, or the same toolpath without a placed tower.
 */
export function addToolChangePurges(printer: Printer, toolpath: PathPoint[]): PathPoint[] {
    if (!printer.purgeTower || !printer.purgeTowerPosition) return toolpath;
    const tower = makePurgeTowerSpec(printer);

    const out: PathPoint[] = [];
    let current: number | undefined;
    let highest = -Infinity;
    let towerHeight = 0;
    for (const point of toolpath) {
        if (point.role === 'purgeTower' && point.point.z > towerHeight) towerHeight = point.point.z;
    }

    const travel = (x: number, y: number, z: number, extruder?: number, speed: number = TOOLCHANGE_CROSSING_SPEED): PathPoint => ({
        point: new THREE.Vector3(x, y, z),
        travel: true,
        role: 'approach',
        speed,
        ...(extruder !== undefined ? { extruder } : {}),
    });

    for (const point of toolpath) {
        const incoming = point.extruder;
        if (incoming !== undefined && current !== undefined && incoming !== current && out.length) {
            const purge = purgeLayers(printer, incoming, towerHeight, tower);
            towerHeight = purge.height;
            const safeZ = Math.min(printer.machine_height, Math.max(highest, towerHeight) + TRAVEL_CLEARANCE);
            const from = out[out.length - 1].point;
            const start = purge.path[0].point;
            const end = purge.path[purge.path.length - 1].point;
            // Where printing carries on from: the point itself for a travel, the previous point
            // for an extrusion, which starts there.
            const landing = point.travel ? point.point : from;

            const retract = Math.max(0, printer.requireExtruder(incoming).purgeRetract ?? 0);

            out.push(travel(from.x, from.y, Math.max(safeZ, from.z)));
            out.push(travel(start.x, start.y, safeZ, incoming));
            // Its first point is the way down to the start of the spiral.
            purge.path[0].speed = TOOLCHANGE_CROSSING_SPEED;
            for (const step of purge.path) out.push(step);
            if (retract > 0) out.push({ ...travel(end.x, end.y, end.z, incoming), filamentMove: -retract });
            let wipeEnd = end;
            for (const w of wipeBack(purge.path)) {
                out.push(travel(w.x, w.y, w.z, incoming, PURGE_TOWER_WIPE_SPEED));
                wipeEnd = w;
            }
            out.push(travel(wipeEnd.x, wipeEnd.y, safeZ, incoming));
            out.push(travel(landing.x, landing.y, Math.max(safeZ, landing.z), incoming));
            const down = travel(landing.x, landing.y, landing.z, incoming);
            if (retract > 0) down.filamentMove = retract;
            out.push(down);
            if (towerHeight > highest) highest = towerHeight;
        }
        if (incoming !== undefined) current = incoming;
        out.push(point);
        if (!point.travel && point.point.z > highest) highest = point.point.z;
    }
    return out;
}
