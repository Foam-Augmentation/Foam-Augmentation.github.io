import * as THREE from 'three';
import ClipperLib from 'clipper-lib';
import {
    ARC_TOLERANCE,
    CLIPPER_MITER_LIMIT,
    CLIPPER_SCALE,
    SHELL_OFFSET_PADDING,
    SLICE_Z_EPSILON,
    areaPaths,
    buildSliceRegionBVH,
    connectSegments,
    executeOffset,
    getBoundarySegments,
    getBounds,
    getHolesAndOuters,
    pointInPolygon,
    polygonsFromPaths,
    sliceMeshIntoLayers,
    toClipperPath,
    type PolygonWithHoles,
    type ShellLine,
    type SliceRegion,
} from './TreeSlicer';

// ---------------------------------------------------------------------------------------------
// The regions of a Foam Print whose shell (walls, bottom layers and top layers) PrusaSlicer worked out.
//
// PrusaSlicer's lines are the shell regions. The foam regions are what those lines leave open:
// the area inside the walls, starting on top of the bottom layers and ending under the top layers. Everything
// after this (the region tree, the chunks, the path) treats them like any other region.
// ---------------------------------------------------------------------------------------------

/** One layer of a shell. */
export interface ShellSliceLayer {
    /** Height (mm) of the top of the layer, which its lines are printed at, above the bottom of the model. */
    top: number;
    /** The lines, in the model's own x and y. */
    lines: ShellLine[];
}

/** The shell of one Foam Print, as PrusaSlicer worked it out (see sliceFoamShells). */
export interface ShellSlice {
    /** The layers, lowest first. */
    layers: ShellSliceLayer[];
    /** The layer height (mm) it was sliced at. */
    layerHeight: number;
    /** The width (mm) of an ordinary line. Arachne makes some wider or narrower. */
    lineWidth: number;
    /** How many solid layers face down (bottom layers), 0 for none. */
    bottomSolidLayers: number;
    /** How many solid layers face up (top layers), 0 for none. */
    topSolidLayers: number;
}

/** One separate outline of a shell layer, and the area its walls leave open. */
interface ShellRoom {
    outline: PolygonWithHoles;
    /** The area inside the inner face of the walls. A bottom or top layer can still cover it. */
    open: PolygonWithHoles[];
}

/** One layer of a shell as the foam sees it. */
export interface ShellLevel {
    /** Height (mm) of the bottom of the layer, in the model's own coordinates. */
    height: number;
    rooms: ShellRoom[];
    /** The area its bottom and top layers cover. */
    solid: ClipperLib.Paths;
}

/** Gaps between lines, and strips of area, narrower than this (mm) are rounding and are closed up. */
const SLIVER = 0.1;
/** A line whose width changes by less than this (mm) is treated as one of its average width. */
const EVEN_WIDTH = 0.02;
/** Two points closer than this (mm) are the same when a layer is compared with the one below it. */
const SAME_POINT = 0.0005;

/** Clips two sets of paths, both read with the non-zero rule. */
function clip(type: ClipperLib.ClipType, subject: ClipperLib.Paths, cutter: ClipperLib.Paths): ClipperLib.Paths {
    if (!subject.length) return [];
    const clipper = new ClipperLib.Clipper();
    clipper.AddPaths(subject, ClipperLib.PolyType.ptSubject, true);
    if (cutter.length) clipper.AddPaths(cutter, ClipperLib.PolyType.ptClip, true);
    const solution: ClipperLib.Paths = [];
    clipper.Execute(type, solution, ClipperLib.PolyFillType.pftNonZero, ClipperLib.PolyFillType.pftNonZero);
    return solution;
}

/**
 * The area some lines cover, with gaps narrower than SLIVER between them closed.
 *
 * @param {ShellLine[]} lines The lines.
 * @returns {ClipperLib.Paths} The area, in Clipper's scaled units.
 */
export function shellLineArea(lines: ShellLine[]): ClipperLib.Paths {
    // Lines of about the same width are widened together.
    const byWidth = new Map<number, { path: ClipperLib.Path; end: ClipperLib.EndType }[]>();
    const add = (points: THREE.Vector3[], closed: boolean, width: number) => {
        const path = toClipperPath(points);
        if (path.every(p => p.X === path[0].X && p.Y === path[0].Y)) {
            path.splice(0, path.length, path[0], { X: path[0].X + 1, Y: path[0].Y });
            closed = false;
        }
        const key = Math.round(width * 100);
        const list = byWidth.get(key) ?? [];
        byWidth.set(key, list);
        list.push({ path, end: closed ? ClipperLib.EndType.etClosedLine : ClipperLib.EndType.etOpenRound });
    };
    for (const line of lines) {
        const low = Math.min(...line.widths);
        const high = Math.max(...line.widths);
        if (high - low < EVEN_WIDTH) {
            add(line.points, line.closed, (low + high) / 2);
        } else {
            line.widths.forEach((width, i) =>
                add([line.points[i], line.points[(i + 1) % line.points.length]], false, width));
        }
    }

    const grown: ClipperLib.Paths = [];
    for (const [key, group] of byWidth) {
        const offset = new ClipperLib.ClipperOffset(CLIPPER_MITER_LIMIT, ARC_TOLERANCE * CLIPPER_SCALE);
        for (const { path, end } of group) offset.AddPath(path, ClipperLib.JoinType.jtRound, end);
        const solution: ClipperLib.Paths = [];
        offset.Execute(solution, (key / 200 + SLIVER / 2) * CLIPPER_SCALE);
        for (const path of solution) grown.push(path);
    }
    return grown.length ? executeOffset(clip(ClipperLib.ClipType.ctUnion, grown, []), -SLIVER / 2) : [];
}

/** Drops the parts of an area narrower than SLIVER. */
function withoutSlivers(paths: ClipperLib.Paths): ClipperLib.Paths {
    return paths.length ? executeOffset(executeOffset(paths, -SLIVER / 2), SLIVER / 2) : [];
}

/** A line as a closed ring: itself if it is closed, and there and back again if it is not. */
function ringOf(line: ShellLine, z: number): THREE.Vector3[] {
    const ring = line.points.map(p => new THREE.Vector3(p.x, p.y, z));
    if (!line.closed) {
        for (let i = line.points.length - 2; i > 0; i--) ring.push(ring[i].clone());
    }
    return ring;
}

/** Whether two outlines or lines have the same points, in the same order. */
function samePoints(a: THREE.Vector3[], b: THREE.Vector3[]): boolean {
    return a.length === b.length && a.every((p, i) => Math.abs(p.x - b[i].x) < SAME_POINT && Math.abs(p.y - b[i].y) < SAME_POINT);
}

function sameLines(a: ShellLine[], b: ShellLine[]): boolean {
    return a.length === b.length && a.every((line, i) => line.closed === b[i].closed && samePoints(line.points, b[i].points)
        && line.widths.every((width, k) => Math.abs(width - b[i].widths[k]) < SAME_POINT));
}

function sameOutline(a: PolygonWithHoles, b: PolygonWithHoles): boolean {
    return samePoints(a.outer, b.outer) && a.holes.length === b.holes.length && a.holes.every((hole, i) => samePoints(hole, b.holes[i]));
}

/** Twice the area inside a ring, whichever way it winds. */
function ringSize(ring: THREE.Vector3[]): number {
    let sum = 0;
    for (let i = 0; i < ring.length; i++) {
        const p = ring[i], q = ring[(i + 1) % ring.length];
        sum += p.x * q.y - q.x * p.y;
    }
    return Math.abs(sum);
}

/**
 * Turns the shell PrusaSlicer worked out into shell regions, one per layer for each separate
 * outline of the model, like the built-in shell's (see extractShellRegionsFromLayer).
 *
 * @param {THREE.Mesh} mesh The model with its rotation and scale baked in, for its outlines.
 * @param {ShellSlice} shell Its shell.
 * @returns {{ regions: SliceRegion[], levels: ShellLevel[] }} The regions, and what each layer
 *          leaves open for the foam (see extractFoamRegionsInShell).
 */
export function extractShellRegions(mesh: THREE.Mesh, shell: ShellSlice): { regions: SliceRegion[]; levels: ShellLevel[] } {
    mesh.geometry.computeBoundingBox();
    const bottom = mesh.geometry.boundingBox!.min.z + SLICE_Z_EPSILON;
    // PrusaSlicer takes a layer's outline halfway up the layer.
    const outlines = sliceMeshIntoLayers(mesh, shell.layerHeight, shell.layerHeight / 2);

    const regions: SliceRegion[] = [];
    const levels: ShellLevel[] = [];
    // What the layer below came to. A part with upright walls is the same layer many times over.
    let below: { outline: PolygonWithHoles; walls: ShellLine[]; open: PolygonWithHoles[]; inside: PolygonWithHoles[] }[] = [];

    for (const layer of shell.layers) {
        const index = Math.max(0, Math.round(layer.top / shell.layerHeight) - 1);
        const height = bottom + index * shell.layerHeight;
        const segments = outlines[index]?.segments ?? [];
        const layerOutlines: PolygonWithHoles[] = segments.length ? getHolesAndOuters(connectSegments(segments)) : [];

        // Each line goes with the outline it is in. Outlines do not overlap, so that is one at most.
        const linesOf: ShellLine[][] = layerOutlines.map(() => []);
        const loose: ShellLine[] = [];
        for (const line of layer.lines) {
            const next = line.points[1] ?? line.points[0];
            const middle = line.points[0].clone().add(next).multiplyScalar(0.5);
            const owner = layerOutlines.findIndex(outline =>
                pointInPolygon(middle, outline.outer) && !outline.holes.some(hole => pointInPolygon(middle, hole)));
            (owner === -1 ? loose : linesOf[owner]).push(line);
        }
        if (loose.length && layerOutlines.length === 1) {
            linesOf[0].push(...loose.splice(0));
        }

        const addRegion = (id: string, lines: ShellLine[], outline?: PolygonWithHoles, inside?: PolygonWithHoles[]) => {
            const rings = lines.map(line => ringOf(line, height));
            // The outermost loop is the contour, which other parts measure their way to.
            let first = 0;
            rings.forEach((ring, i) => { if (ringSize(ring) > ringSize(rings[first])) first = i; });
            const contour = rings[first];
            const holes = rings.filter((_, i) => i !== first);
            regions.push({
                id,
                height,
                contour,
                holes,
                bounds: getBounds(outline ? outline.outer : rings.flat(), height),
                extruder: 0,
                BVH: buildSliceRegionBVH(getBoundarySegments(contour, holes)),
                shell: true,
                shellLines: lines,
                footprint: outline,
                wall: outline && inside && { outline, inside },
            });
        };

        const current: typeof below = [];
        const rooms: ShellRoom[] = [];
        layerOutlines.forEach((outline, i) => {
            const walls = linesOf[i].filter(line => !line.solid);
            let known = below.find(other => sameOutline(other.outline, outline) && sameLines(other.walls, walls));
            if (!known) {
                const open = withoutSlivers(clip(ClipperLib.ClipType.ctDifference, areaPaths([outline]), shellLineArea(walls)));
                known = {
                    outline,
                    walls,
                    open: polygonsFromPaths(open, height),
                    // The middle of the innermost line is half a line out from its inner face.
                    inside: open.length ? polygonsFromPaths(executeOffset(open, shell.lineWidth / 2), height) : [],
                };
            }
            current.push(known);
            rooms.push({ outline, open: known.open });
            if (linesOf[i].length) {
                addRegion(`region_${height.toFixed(3)}_${i}_S`, linesOf[i], outline, known.inside);
            }
        });
        if (loose.length) {
            addRegion(`region_${height.toFixed(3)}_loose_S`, loose);
        }
        below = current;

        levels.push({ height, rooms, solid: shellLineArea(layer.lines.filter(line => line.solid)) });
    }
    return { regions, levels };
}

/**
 * Cuts the foam regions of a model out of what its shell leaves open.
 *
 * With bottom layers, the foam starts on top of the ones the model stands on, and every foam layer
 * moves up by as much. With top layers, foam is left out where they start in the lower half of the
 * foam layer, and kept where they start in the upper half: the foam under them ends within half a
 * layer of them, and they are printed onto it.
 *
 * @param {THREE.Mesh} mesh The model with its rotation and scale baked in.
 * @param {ShellSlice} shell Its shell.
 * @param {ShellLevel[]} levels What each layer of the shell leaves open (see extractShellRegions).
 * @param {number} deltaZ The thickness (mm) of a foam layer.
 * @param {number} gap How far (mm) inside the inner face of a wall a region's edge is.
 * @returns {SliceRegion[]} The foam regions, lowest first.
 */
export function extractFoamRegionsInShell(
    mesh: THREE.Mesh,
    shell: ShellSlice,
    levels: ShellLevel[],
    deltaZ: number,
    gap: number,
): SliceRegion[] {
    const box = mesh.geometry.boundingBox!;
    const levelAt = new Map(levels.map(level => [Math.round((level.height - box.min.z) / shell.layerHeight), level]));
    // The number of the shell layer a height above the bottom of the model is in.
    const numberAt = (above: number) => Math.floor(above / shell.layerHeight + 1e-3);
    const start = shell.bottomSolidLayers * shell.layerHeight;

    const regions: SliceRegion[] = [];
    for (let k = 0; ; k++) {
        const above = start + k * deltaZ;
        const z = box.min.z + SLICE_Z_EPSILON + above;
        if (!(z <= box.max.z - SLICE_Z_EPSILON)) break;
        const level = levelAt.get(numberAt(above));
        if (!level) continue;

        let blocked: ClipperLib.Paths = [];
        if (shell.topSolidLayers > 0) {
            for (let n = numberAt(above); n * shell.layerHeight < above + deltaZ / 2 - 1e-6; n++) {
                for (const path of levelAt.get(n)?.solid ?? []) blocked.push(path);
            }
            // What is still open above is a bottom layer with foam on top, not a top layer.
            const overhead = levelAt.get(numberAt(above + deltaZ / 2 + shell.topSolidLayers * shell.layerHeight));
            const openAbove = areaPaths((overhead?.rooms ?? []).flatMap(room => room.open));
            blocked = clip(ClipperLib.ClipType.ctDifference, blocked, openAbove);
        }
        const keepOut = blocked.length ? executeOffset(withoutSlivers(blocked), gap + SHELL_OFFSET_PADDING) : [];

        level.rooms.forEach(({ outline, open }, i) => {
            if (!open.length) return;
            let area = executeOffset(areaPaths(open), -(gap + SHELL_OFFSET_PADDING));
            if (keepOut.length) area = clip(ClipperLib.ClipType.ctDifference, area, keepOut);
            // The notch where a wall loop starts and ends can leave a sliver right at the wall.
            const pieces = polygonsFromPaths(withoutSlivers(area), z).filter(piece => piece.outer.length >= 3);
            // A piece of a split outline only has its own contour to go on. An outline that stayed
            // whole keeps its original bounds and remembers the outline it was inset from.
            const split = pieces.length > 1;
            pieces.forEach((piece, j) => {
                regions.push({
                    id: j === 0 ? `region_${z.toFixed(3)}_${i}` : `region_${z.toFixed(3)}_${i}_${j}`,
                    height: z,
                    contour: piece.outer,
                    holes: piece.holes,
                    bounds: getBounds(split ? piece.outer : outline.outer, z),
                    extruder: 0,
                    BVH: buildSliceRegionBVH(getBoundarySegments(piece.outer, piece.holes)),
                    shell: false,
                    footprint: split || keepOut.length ? undefined : outline,
                });
            });
        });
    }
    return regions;
}
