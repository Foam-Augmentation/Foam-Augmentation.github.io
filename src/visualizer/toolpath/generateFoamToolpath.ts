import * as THREE from 'three';
import type Visualizer from '../Visualizer';
import type Printer from '../../printer/Printer';
import type { VTPSettings } from '../../printer/Printer';
import type { EverydayModel, PointCloudPoint } from '../types/modelTypes';
import {
    sliceMeshIntoLayers,
    extractRegionsFromLayer,
    buildRegionTree,
    SliceRegion,
    generateBoundaryContours,
    generateInsetContourTree,
    getBounds,
    connectIsocontours,
    buildChunkForest,
    ChunkNode,
    ChunkSource,
    extractRegionsFromPointCloud,
    pointAlongLine,
    pointInPolygon,
    offsetRegion,
    getBoundarySegments,
    buildSliceRegionBVH,
    LineSegment,
    SliceRegionBVHNode,
    extractShellRegionsFromLayer,
    subtractRegions,
    PolygonWithHoles,
    RegionNode,
    ShellWall,
    wallOverhang,
    keepAwayFrom,
    buildSupportRegionTree,
    type ShellLine,
    type SupportIslandInput,
} from '../utils/TreeSlicer';
import { extractFoamRegionsInShell, extractShellRegions, type ShellSlice } from '../utils/shellRegions';
import { DEFAULT_FOAM_SHELL_CONFIG } from './foamShells';
import { notify } from '../gui/notify';
import { FEATURE, type PathPoint } from './pathTypes';
import { buildToolpathPreview } from './toolpathPreview';
import { applyLayerHeight, LayerHeights, LayerStack, ModelContext } from './layerHeights';
import { getRequiredZOffset } from './collision';
import { coilDiameter, coilReach, coilWallInset } from './coilModel';
import { makePurgeTowerSpec, purgeTowerLayer, type PurgeTowerSpec } from './purgeTower';
import {
    BOUNDARY_FIRST_LAYER_Z,
    BOUNDARY_LAYER_HEIGHT,
    BOUNDARY_OFFSET,
    BOUNDS_TOLERANCE,
    COLLISION_OFFSET_TOLERANCE,
    CURVE_AUGMENT_EXTRA_FLAT_LAYERS,
    LAYER_INDEX_TOLERANCE,
    POINT_CLOUD_ALPHA,
    PURGE_LINE_COUNT,
    PURGE_LINE_SEPARATION,
    PURGE_LINE_Z,
    TOOLPATH_FILL_DISTANCE,
    TRAVEL_CLEARANCE,
    TRAVEL_PREVIEW_COLOR,
} from './toolpathConstants';

export type { PathPoint, PathRole } from './pathTypes';

/** How far inside the inner face of PrusaSlicer's walls the foam regions are cut, in thread diameters. */
const FOAM_WALL_GAP = 1.5;
/** How far (mm) inside a region's edge a scan line that falls exactly on that edge is cut. */
const SCAN_EDGE_INSET = 1e-6;
/** Scan line pieces shorter than this (mm) are not printed: the outline only touches the line there. */
const MIN_SCAN_LINE_LENGTH = 0.01;
/** A foam region's edge is checked for the H* its gradient gives there at its corners and this often (mm) in between. */
const WALL_GRADIENT_SAMPLE_SPACING = 1;
/**
 * Parts narrower than this (mm) of where a wall leans over the foam of its layer are taken for
 * rounding and ignored. In a 1.7 mm layer, a wall has to lean less than about 0.7° for that.
 */
const WALL_OVERHANG_NOISE = 0.02;
/**
 * The alpha radius of a sampled area, in sampling grid steps, when that is more than
 * POINT_CLOUD_ALPHA. A grid's own triangles have a circumradius of 0.71 steps; anything below
 * that would throw the whole area away.
 */
const POINT_CLOUD_ALPHA_GRID_STEPS = 1.5;

/**
 * Throws a readable error for a parameter that has to be positive. A zero or negative layer
 * thickness, line spacing or grid size would otherwise make a slicing loop run forever.
 *
 * @param {number} value The value to check.
 * @param {string} name What to call the value in the error message.
 */
function assertPositive(value: number, name: string): void {
    if (!Number.isFinite(value) || value <= 0) {
        throw new Error(`${name} must be greater than 0 (it is ${value}).`);
    }
}

/**
 * Appends every element of one array to another. Used instead of `target.push(...source)`,
 * which passes each element as a call argument and overflows the stack on long toolpaths.
 */
function pushAll<T>(target: T[], source: T[]): void {
    for (const item of source) {
        target.push(item);
    }
}

/**
 * Removes a model's toolpath visualization from the scene and frees its GPU resources.
 *
 * @param {Visualizer} visualizer The visualizer whose scene holds the visualization.
 * @param {EverydayModel} modelObj The model to clear the visualization of.
 */
function removeToolpathVisualization(visualizer: Visualizer, modelObj: EverydayModel): void {
    if (!modelObj.toolpathVisualizationObject) {
        return;
    }
    visualizer.scene.remove(modelObj.toolpathVisualizationObject);
    modelObj.toolpathVisualizationObject.traverse((child: any) => {
        if (child.geometry) child.geometry.dispose();
        if (child.material) child.material.dispose();
    });
    modelObj.toolpathVisualizationObject = undefined;
}


/**
 * Gets the smallest distance from a contour to a given point.
 * 
 * @param {THREE.Vector3} point The point to find the distance to
 * @param {THREE.Vector3} contour The contour to find the distance from
 * @returns {number} The lowest possible distance from the given contour to the given point.
 */
function contourDistToPoint(
    point: THREE.Vector3,
    contour: THREE.Vector3[]
): number {
    let lowestDist = Infinity
    let lastPoint = contour[contour.length - 1];
    for (const contourPoint of contour) {
        let closestPointOnLine: THREE.Vector3 = new THREE.Vector3;
        const line = new THREE.Line3(lastPoint, contourPoint);
        line.closestPointToPoint(point, true, closestPointOnLine);
        const dist = point.distanceTo(closestPointOnLine);
        if (dist < lowestDist) {
            lowestDist = dist;
        }
        lastPoint = contourPoint;
    }
    return lowestDist;
}


/**
 * Fills a toolpath with points so that the maximum distance between points is fillDist.
 * Maintains parameters for filled points.
 * Used for curving the toolpath and for gradients.
 * 
 * @param {PathPoint[]} toolpath The toolpath to fill
 * @param {number} fillDist The maximum distance points can be from each other in the toolpath
 * @returns {PathPoint[]} The new path filled with points.
 */
function fillToolpath(
    toolpath: PathPoint[],
    fillDist: number
): PathPoint[] {
    const newPath: PathPoint[] = [];
    if (!toolpath.length) {
        return newPath;
    }
    for (let i = 0; i < toolpath.length - 1; i++) {
        const point = toolpath[i];
        const nextPoint = toolpath[i + 1];
        newPath.push(point);
        const dist = point.point.distanceTo(nextPoint.point);

        // A move whose filament an outside slicer worked out (PrusaSlicer's supports) is kept
        // whole: points in between would each be extruded on top of the move's full amount.
        if (dist > fillDist && nextPoint.extrusion === undefined) {
            // A travel move that starts or ends on a helper point (purge tower, approach) is itself
            // only an approach: its in-between points can be far above the model, so they must not
            // be mistaken for model points or for part of the tower.
            const role = nextPoint.travel
                ? (nextPoint.role !== undefined || point.role !== undefined ? 'approach' : undefined)
                : nextPoint.role;
            for (let j = 1; j < Math.floor(dist / fillDist); j++) {
                newPath.push({
                    point: pointAlongLine(point.point, nextPoint.point, j * fillDist),
                    travel: nextPoint.travel,
                    regularSegment: nextPoint.regularSegment,
                    ironing: nextPoint.ironing,
                    role: role,
                    layerHeight: nextPoint.layerHeight,
                    beadArea: nextPoint.beadArea,
                    initialMaterial: nextPoint.initialMaterial,
                    // The points in between are part of the move to nextPoint.
                    objectId: nextPoint.objectId,
                    layer: nextPoint.layer,
                    feature: nextPoint.feature,
                    extruder: point.extruder,
                    hStar: point.hStar,
                    vStar: point.vStar,
                    edot: point.edot,
                    deltaL: point.deltaL
                });
            }
        }
    }

    newPath.push(toolpath[toolpath.length - 1])
    return newPath;
}


/**
 * Fills a contour so the maximum distance between points is fillDist.
 * 
 * @param {THREE.Vector3[]} contour The contour to fill
 * @param {number} fillDist The maximum distance between points
 * @returns {THREE.Vector3[]} The new filled contour
 */
function fillContour(
    contour: THREE.Vector3[],
    fillDist: number
): THREE.Vector3[] {
    const newPath: THREE.Vector3[] = [];
    for (let i = 0; i < contour.length - 1; i++) {
        const point = contour[i];
        const nextPoint = contour[i + 1];
        newPath.push(point);
        const dist = point.distanceTo(nextPoint);

        if (dist > fillDist) {
            for (let i = 1; i < Math.floor(dist / fillDist); i++) {
                newPath.push(pointAlongLine(point, nextPoint, i * fillDist));
            }
        }
    }

    newPath.push(contour[contour.length - 1])
    return newPath;
}


/**
 * Creates a rectilinear path to fill in a given contour.
 * Certain contour geometries may cause the toolpath to go outside of the contour.
 * 
 * @param {THREE.Vector3[]} contour The contour to create the path inside of.
 * @param {number} deltaL How far apart the infill lines will be.
 * @param {boolean} scanX If true, the lines will have a constant x and varying y instead of the other way around.
 * @param {lastLayerPoint} lastLayerPoint The last point printed so far. It will try to start as close to this as possible.
 * @returns {THREE.Vector3[]}
 */
function generateRectilinearInfill(
    contour: THREE.Vector3[],
    deltaL: number,
    scanX: boolean,
    lastLayerPoint: THREE.Vector3,
    edot?: number,
): PathPoint[] {
    const toolpath: PathPoint[] = [];
    assertPositive(deltaL, 'Line spacing (deltaL)');
    if (!contour.length) {
        return toolpath;
    }
    const bounds = getBounds(contour, contour[0].z);
    const corners = [new THREE.Vector3(bounds.min.x, bounds.min.y, bounds.min.z), new THREE.Vector3(bounds.min.x, bounds.max.y, bounds.min.z),
    new THREE.Vector3(bounds.max.x, bounds.max.y, bounds.min.z), new THREE.Vector3(bounds.max.x, bounds.min.y, bounds.min.z)]

    let lowestDist = Infinity;
    let startPoint = new THREE.Vector3;
    for (const corner of corners) {
        const dist = corner.distanceTo(lastLayerPoint);
        if (dist < lowestDist) {
            lowestDist = dist;
            startPoint = corner;
        }
    }

    let atRight = false;
    let atTop = false;

    if (startPoint.x === bounds.min.x && scanX) {
        atRight = false;
    } else if (scanX) {
        atRight = true;
    } else if (startPoint.y === bounds.min.y) {
        atRight = false;
    } else {
        atRight = true;
    }

    if (startPoint.x === bounds.min.x && !scanX) {
        atTop = false;
    } else if (!scanX) {
        atTop = true;
    } else if (startPoint.y === bounds.min.y) {
        atTop = false;
    } else {
        atTop = true;
    }

    let scanLength = ((scanX ? bounds.max.x - bounds.min.x : bounds.max.y - bounds.min.y) / deltaL) + 1;
    const remainder = scanLength - Math.floor(scanLength);
    scanLength = Math.floor(scanLength);

    if (scanX) {
        startPoint.setX(startPoint.x + (atRight ? -1 : 1) * remainder / 2);
    } else {
        startPoint.setY(startPoint.y + (atRight ? -1 : 1) * remainder / 2)
    }

    for (let i = 0; i < scanLength; i++) {
        const currentScanPoint = (atRight ? -i * deltaL : i * deltaL) + (scanX ? (startPoint.x) : (startPoint.y));
        const intersections: THREE.Vector3[] = [];
        for (let i = 0; i < contour.length; i++) {
            const a = contour[i];
            const b = contour[(i + 1) % contour.length];
            if (scanX) {
                if ((a.x <= currentScanPoint && b.x > currentScanPoint) || (b.x <= currentScanPoint && a.x > currentScanPoint)) {
                    // Edge crosses the scanline
                    const t = (currentScanPoint - a.x) / (b.x - a.x);
                    const y = a.y + t * (b.y - a.y);
                    intersections.push(new THREE.Vector3(currentScanPoint, y, contour[0].z));
                }
            } else {
                if ((a.y <= currentScanPoint && b.y > currentScanPoint) || (b.y <= currentScanPoint && a.y > currentScanPoint)) {
                    // Edge crosses the scanline
                    const t = (currentScanPoint - a.y) / (b.y - a.y);
                    const x = a.x + t * (b.x - a.x);
                    intersections.push(new THREE.Vector3(x, currentScanPoint, contour[0].z));
                }
            }
        }

        if (intersections.length <= 1) {
            toolpath.push(...intersections.map(point => {
                return{
                    point,
                    travel: false,
                    edot
                }
            }));
            continue;
        }

        intersections.sort((a, b) => scanX ? (atTop ? b.y - a.y : a.y - b.y) : (atTop ? b.x - a.x : a.x - b.x));

        toolpath.push({point: intersections[0],travel: false, edot});
        toolpath.push({point: intersections[intersections.length - 1],travel: false, edot});
        atTop = !atTop;
    }

    return toolpath;
}

/**
 * Slices a region's boundary along an X or Y axis-aligned line
 * and returns the intersection points sorted along the perpendicular axis.
 *
 * Walks the region's BVH rather than its whole segment list: a node whose bounds don't reach the
 * slice line can't hold a segment that crosses it, so the entire subtree underneath is skipped.
 * A scan line only crosses the boundary a handful of times, so this visits far fewer segments
 * than there are in the region.
 *
 * @param {SliceRegionBVHNode} bvh The root of the BVH over the boundary segments to slice.
 * @param {'x' | 'y'} axis The axis the slice line is perpendicular to.
 * @param {number} sliceValue Where along that axis to slice.
 * @param {number} epsilon Tolerance for skipping parts of the BVH that are clear of the slice line.
 * @returns {THREE.Vector3[]} The points where the boundary crosses the line, sorted along the other
 *          axis. Always an even number for a closed boundary; where the boundary only touches the
 *          line, the same point comes back twice.
 */
export function sliceSegments(
  bvh: SliceRegionBVHNode,
  axis: 'x' | 'y',
  sliceValue: number,
  epsilon: number = 1e-6
): THREE.Vector3[] {
  const intersections: THREE.Vector3[] = [];
  const crossAxis = axis === 'x' ? 'y' : 'x';

  // Iterative rather than recursive so that a deep tree can't overflow the stack. A node with no
  // children is a leaf and holds segments; an internal node's leafSegments is empty, so the
  // segment loop below is a no-op for it.
  const stack: SliceRegionBVHNode[] = [bvh];

  while (stack.length) {
    const node = stack.pop()!;

    // 1. Skip nodes completely on one side of the cutting line, along with everything below them
    if (sliceValue < node.min[axis] - epsilon || sliceValue > node.max[axis] + epsilon) {
      continue;
    }

    if (node.left) stack.push(node.left);
    if (node.right) stack.push(node.right);

    for (const segment of node.leafSegments) {
      const startVal = segment.start[axis];
      const endVal = segment.end[axis];

      const minVal = Math.min(startVal, endVal);
      const maxVal = Math.max(startVal, endVal);

      // 2. Skip segments completely on one side of the cutting line. A leaf's bounds are looser
      // than its individual segments, so this still has to be checked per segment.
      if (sliceValue < minVal - epsilon || sliceValue > maxVal + epsilon) {
        continue;
      }

      // 3. A segment crosses the line when its ends are on different sides of it, an end exactly
      // on the line counting as below. That half-open rule is what keeps the number of crossings
      // even on a closed outline: a vertex the outline passes straight through is counted once
      // (by one of its two segments), a vertex where the outline only touches the line is counted
      // twice or not at all, and a segment lying on the line is not counted, its neighbours are.
      if ((startVal <= sliceValue) === (endVal <= sliceValue)) {
        continue;
      }

      // 4. The ends differ, so the division is safe and t is within [0, 1].
      const t = (sliceValue - startVal) / (endVal - startVal);
      intersections.push(segment.start.clone().lerp(segment.end, t));
    }
  }

  // 5. Sort points along the cross axis (e.g., if X-slice, sort from lowest to highest Y)
  intersections.sort((a, b) => a[crossAxis] - b[crossAxis]);

  return intersections;
}

/**
 * Creates a rectilinear path filling a region that may have holes: the region's boundary is cut
 * along evenly spaced scan lines, and the pieces of each line that lie inside the region are
 * printed nearest-first.
 *
 * @param {SliceRegionBVHNode} boundaryBVH BVH over the boundary segments (outer contour and holes) to cut.
 * @param {THREE.Vector3[]} outContour The outer contour, which sets the area the scan lines cover.
 * @param {number} deltaL How far apart the infill lines are. Must be positive.
 * @param {boolean} scanX If true, the lines have a constant x and varying y instead of the other way around.
 * @param {THREE.Vector3} lastLayerPoint The last point printed so far. The path starts as close to it as possible.
 * @param {number} [edot] Filament feed rate to tag the extruding points with.
 * @returns {PathPoint[]} The infill path. Empty if no scan line crosses the region.
 * @throws {Error} If a scan line crosses the boundary an odd number of times (the outline is open).
 */
function generateRectilinearInfillWithHoles(
    boundaryBVH: SliceRegionBVHNode,
    outContour: THREE.Vector3[],
    deltaL: number,
    scanX: boolean,
    lastLayerPoint: THREE.Vector3,
    edot?: number,
): PathPoint[] {
    assertPositive(deltaL, 'Line spacing (deltaL)');
    if (!outContour.length) {
        return [];
    }
    const axis = scanX ? 'x': 'y';
    const bounds = getBounds(outContour, outContour[0].z);
    const corners = [new THREE.Vector3(bounds.min.x, bounds.min.y, bounds.min.z), new THREE.Vector3(bounds.min.x, bounds.max.y, bounds.min.z),
    new THREE.Vector3(bounds.max.x, bounds.max.y, bounds.min.z), new THREE.Vector3(bounds.max.x, bounds.min.y, bounds.min.z)]

    let lowestDist = Infinity;
    let startPoint = new THREE.Vector3;
    for (const corner of corners) {
        const dist = corner.distanceTo(lastLayerPoint);
        if (dist < lowestDist) {
            lowestDist = dist;
            startPoint = corner;
        }
    }

    // Whether the scan starts at the high end of the scan axis and works its way down.
    let atRight = false;

    if (startPoint.x === bounds.min.x && scanX) {
        atRight = false;
    } else if (scanX) {
        atRight = true;
    } else if (startPoint.y === bounds.min.y) {
        atRight = false;
    } else {
        atRight = true;
    }

    const scanLength = ((scanX ? bounds.max.x - bounds.min.x : bounds.max.y - bounds.min.y) / deltaL) + 1;
    const remainder = scanLength - Math.floor(scanLength);

    if (scanX) {
        startPoint.setX(startPoint.x + (atRight ? -1 : 1) * remainder / 2);
    } else {
        startPoint.setY(startPoint.y + (atRight ? -1 : 1) * remainder / 2)
    }

    const printLines: LineSegment[] = [];
    const firstCut = startPoint[axis];
    const cutStep = deltaL * (atRight ? -1 : 1);

    // Stepped by index rather than by repeated addition, so rounding cannot drift or stall the loop.
    for (let k = 0; ; k++) {
        const cutposition = firstCut + k * cutStep;
        if (!(bounds.min[axis] <= cutposition && cutposition <= bounds.max[axis])) {
            break;
        }
        // A line exactly on the edge of the region is cut just inside it, so the first and the
        // last line are treated alike (the crossing rule counts an end on the line as below it).
        const cutInside = Math.min(Math.max(cutposition, bounds.min[axis] + SCAN_EDGE_INSET), bounds.max[axis] - SCAN_EDGE_INSET);
        const points = sliceSegments(boundaryBVH, axis, cutInside);
        if(points.length % 2 != 0){
            throw new Error("Mesh is not watertight: a scan line crosses its outline an odd number of times. Repair the model and try again.");
        }
        for(let i = 0; i < points.length; i+=2){
            // Where the outline only touches the line, the two crossings are the same point.
            if (points[i].distanceTo(points[i+1]) < MIN_SCAN_LINE_LENGTH) {
                continue;
            }
            printLines.push({start:points[i], end:points[i+1]})
        }
    }
    if(!printLines.length){
        return [];
    }
    const toolpath: PathPoint[] = [];
    let printHead = printLines[0].start.distanceTo(startPoint) < printLines[0].end.distanceTo(startPoint) ? printLines[0].start: printLines[0].end;
    //toolpath.push({point: printHead, travel: true}) //travel to start
    while(printLines.length){
        //find closest point to printhead
        let start = false;
        let bestIndex = -1;
        let bestDist = Infinity;
        for(let i = 0; i < printLines.length; i++){
            const distToStart = printHead.distanceTo(printLines[i].start);
            const distToEnd = printHead.distanceTo(printLines[i].end);
            const chosenDist = Math.min(distToStart,distToEnd);
            if(bestIndex == -1 || chosenDist < bestDist){
                bestIndex = i;
                bestDist = chosenDist;
                start = chosenDist == distToStart;
            }
        }
        //travel to segment
        toolpath.push({point: printLines[bestIndex][start ? 'start': 'end'], travel: true});
        //move to other
        toolpath.push({point: printLines[bestIndex][!start ? 'start': 'end'], travel: false, edot});
        printHead = printLines[bestIndex][!start ? 'start': 'end'];
        //remove line
        printLines.splice(bestIndex, 1);
    }

    return toolpath;
}

/**
 * Builds the intermediate travel point that gets the print head from one place to another without
 * dragging it through anything on the way. If the head is above its destination it crosses in x and
 * y first and drops afterwards; otherwise it climbs to the destination's height before crossing.
 *
 * @param {THREE.Vector3} from Where the print head currently is.
 * @param {PathPoint} to The first point of the path being approached.
 * @returns {PathPoint} The travel point to insert before `to`.
 */
function approachTravelPoint(from: THREE.Vector3, to: PathPoint): PathPoint {
    return {
        point: from.z >= to.point.z
            ? new THREE.Vector3(to.point.x, to.point.y, from.z)
            : new THREE.Vector3(from.x, from.y, to.point.z),
        travel: true,
        role: 'approach',
        hStar: to.hStar,
        vStar: to.vStar,
        edot: to.edot,
    };
}

/**
 * Like {@link approachTravelPoint}, but never crosses below a height: if both ends are lower, the
 * head lifts straight up to it, crosses there and comes straight down.
 *
 * @param {THREE.Vector3} from Where the print head currently is.
 * @param {PathPoint} to The first point of the path being approached.
 * @param {number} floor The lowest height (mm) to cross at.
 * @returns {PathPoint[]} The travel points to insert before `to`. The last one is above `to`.
 */
function approachTravelPoints(from: THREE.Vector3, to: PathPoint, floor: number): PathPoint[] {
    if (floor <= Math.max(from.z, to.point.z)) {
        return [approachTravelPoint(from, to)];
    }
    const at = (x: number, y: number): PathPoint => ({
        point: new THREE.Vector3(x, y, floor),
        travel: true,
        role: 'approach',
        hStar: to.hStar,
        vStar: to.vStar,
        edot: to.edot,
    });
    return [at(from.x, from.y), at(to.point.x, to.point.y)];
}

/**
 * Finds the point on a closed contour that is nearest to a target, measured in XY.
 *
 * @returns The distance, the index of the segment (contour[i] -> contour[i + 1]) the point lies on,
 *          and the point itself.
 */
function closestPointOnContour(
    contour: THREE.Vector3[],
    target: THREE.Vector3,
): { dist: number, segIndex: number, point: THREE.Vector3 } {
    // Compare at the contour's own height, so the head being at a different z doesn't skew the result.
    const flatTarget = new THREE.Vector3(target.x, target.y, contour[0].z);
    const closest = new THREE.Vector3();
    let best = { dist: Infinity, segIndex: 0, point: contour[0].clone() };

    for (let i = 0; i < contour.length; i++) {
        const line = new THREE.Line3(contour[i], contour[(i + 1) % contour.length]);
        line.closestPointToPoint(flatTarget, true, closest);
        const dist = closest.distanceTo(flatTarget);
        if (dist < best.dist) {
            best = { dist, segIndex: i, point: closest.clone() };
        }
    }
    return best;
}

/** A line of a shell on its way to the path: PrusaSlicer's, or a plain loop of the built-in shell. */
type PrintableLine = Pick<ShellLine, 'points' | 'closed'> & Partial<ShellLine>;

/**
 * Path for a shell region: its lines as PrusaSlicer worked them out (SliceRegion.shellLines), or
 * else the outer contour and each inner contour (stored in holes) as closed loops. Walls come
 * first, then the solid infill of bottom and top layers.
 *
 * The next line to print is always the one closest to where the head is. A loop starts on its
 * closest segment, at the point on it nearest the head, and goes all the way around until it
 * arrives back at the start; an open line starts at its nearest end. Every line is finished
 * before the next one begins. Points are cloned because makeChunkPath moves them afterwards, and
 * the region's contours are shared with its BVH.
 *
 * @param {SliceRegion} region The shell region to build the path for.
 * @param {THREE.Vector3} startPoint Where the print head is coming from, in the region's coordinates.
 */
function makeShellPath(region: SliceRegion, startPoint: THREE.Vector3): PathPoint[] {
    const path: PathPoint[] = [];
    const lines: PrintableLine[] = region.shellLines
        ?? [region.contour, ...region.holes].map(points => ({ points, closed: true }));
    let head = startPoint;

    for (const solid of [false, true]) {
        const remaining = lines.filter(line => line.points.length >= 2 && (line.solid ?? false) === solid);
        while (remaining.length) {
            // Pick the line closest to the head.
            let bestIdx = 0;
            let best = nearestStart(remaining[0], head);
            for (let i = 1; i < remaining.length; i++) {
                const candidate = nearestStart(remaining[i], head);
                if (candidate.dist < best.dist) {
                    best = candidate;
                    bestIdx = i;
                }
            }
            const { points, closed, beadAreas } = remaining.splice(bestIdx, 1)[0];

            // Every corner to go through, with the plastic laid on the way to it.
            const stops: { point: THREE.Vector3; beadArea?: number }[] = [{ point: best.point }];
            if (closed) {
                // The rest of the segment it starts on, every other segment in order, and the
                // first part of the segment it started on, to close the loop.
                for (let k = 0; k < points.length; k++) {
                    const segment = (best.segIndex + k) % points.length;
                    stops.push({ point: points[(segment + 1) % points.length], beadArea: beadAreas?.[segment] });
                }
                stops.push({ point: best.point, beadArea: beadAreas?.[best.segIndex] });
            } else if (best.segIndex === 0) {
                for (let k = 1; k < points.length; k++) stops.push({ point: points[k], beadArea: beadAreas?.[k - 1] });
            } else {
                for (let k = points.length - 2; k >= 0; k--) stops.push({ point: points[k], beadArea: beadAreas?.[k] });
            }

            // Drop consecutive duplicates (e.g. when the closest point lands exactly on a vertex).
            const deduped = stops.filter((stop, i) => i === 0 || stop.point.distanceToSquared(stops[i - 1].point) > 1e-12);

            deduped.forEach(({ point, beadArea }, i) => {
                // the first point of each line is a travel, the rest are standard (non-VTP) extrusion
                const next: PathPoint = { point: new THREE.Vector3(point.x, point.y, region.height), travel: i === 0, regularSegment: i !== 0 };
                if (i !== 0 && beadArea !== undefined) next.beadArea = beadArea;
                if (i !== 0 && solid) next.feature = FEATURE.solidInfill;
                path.push(next);
            });

            head = deduped[deduped.length - 1].point;
        }
    }
    return path;
}

/**
 * Where a line of a shell would be started from: the nearest point on a loop, or the nearest end
 * of an open line, measured in XY.
 *
 * @returns The distance, the point, and the segment it is on. For an open line the segment is 0
 *          for its first point and its last segment for its last point.
 */
function nearestStart(line: PrintableLine, target: THREE.Vector3): { dist: number, segIndex: number, point: THREE.Vector3 } {
    if (line.closed) return closestPointOnContour(line.points, target);
    const { points } = line;
    const ends = [points[0], points[points.length - 1]].map(end => Math.hypot(end.x - target.x, end.y - target.y));
    return ends[0] <= ends[1]
        ? { dist: ends[0], segIndex: 0, point: points[0] }
        : { dist: ends[1], segIndex: points.length - 1, point: points[points.length - 1] };
}

/**
 * Stacks purge tower layers from the height the tower has already reached up to a target height.
 *
 * The tower keeps its own running height instead of following the model's, because it cannot do
 * anything else: chunks are printed one whole chunk at a time and each one covers its own band of z,
 * so the height the print is at when a tool change comes up moves both up and down, while a tower
 * can only ever grow. Where the model is instead gets handled by the travel move in and out.
 *
 * @param {number} extruder The extruder the tower is being printed with.
 * @param {number} fromHeight How much tower has already been laid down (in mm).
 * @param {number} toHeight The height to bring the tower up to (in mm). Below fromHeight prints nothing.
 * @param {THREE.Vector3} lastPoint Where the print head is coming from.
 * @param {PurgeTowerSpec} tower Where the tower stands and how it is built.
 * @returns {{ path: PathPoint[], height: number }} The layers' toolpath, and the tower's new height.
 */
function makePurgeTowerBlock(
    extruder: number,
    fromHeight: number,
    toHeight: number,
    lastPoint: THREE.Vector3,
    tower: PurgeTowerSpec,
): { path: PathPoint[], height: number } {
    assertPositive(tower.layerHeight, 'Purge tower layer height');
    const layerCount = Math.max(0, Math.ceil((toHeight - fromHeight) / tower.layerHeight));
    const path: PathPoint[] = [];

    for (let i = 1; i <= layerCount; i++) {
        pushAll(path, purgeTowerLayer(extruder, fromHeight + i * tower.layerHeight, tower));
    }

    if (path.length) {
        const approach = approachTravelPoint(lastPoint, path[0]);
        approach.extruder = extruder;
        path.unshift(approach);
    }

    return { path: path, height: fromHeight + layerCount * tower.layerHeight };
}


/**
 * Generates the toolpath for a single chunk.
 *
 * Every point's H*, V* and Edot are resolved here (gradients included) and only then is its
 * height finished off, because H* is what sets how far above the layer below the nozzle rides.
 *
 * @param {ChunkNode} chunk The chunk to print the toolpath for. This should have a modelObj with the
 *                          config to print this chunk with.
 * @param {THREE.Vector3} lastLayerPoint The last point printed so far.
 * @param {Set<string>} printedRegions The ids of every region printed so far; this chunk's are added.
 * @param {number | undefined} height The height layer 0 of the model starts at, in model-local coordinates.
 *                                    Defaults to the bottom of the model's transformed mesh.
 * @param {boolean} initialScanX If true, the first layer scans the x direction, alternating every layer.
 *                               Only applicable for rectilinear infill.
 * @param {number} fillDist Controls the maximum distance points can be from the last in the toolpath. Lowering this
 *                          means more points are generated in the same space, leading to higher accuracy with gradients.
 * @param {LayerHeights} layerHeights How to finish off each point's z, and the placement of each model.
 * @returns {PathPoint[]} The generated toolpath. All foam points will have an hStar, vStar, and edot parameter.
 */
function makeChunkPath(
    chunk: ChunkNode,
    lastLayerPoint: THREE.Vector3,
    printedRegions: Set<string>,
    height: number | undefined,
    initialScanX: boolean,
    fillDist: number,
    layerHeights: LayerHeights,
): PathPoint[] {
    const modelObj = chunk.modelObj!;
    const context = layerHeights.models.get(modelObj);
    if (!context) {
        throw new Error(`No placement information for model "${modelObj.name}".`);
    }

    let lastLayerEndPoint = lastLayerPoint;
    let chunkPath: PathPoint[] = [];
    let scanX = initialScanX;
    const initialConfig = modelObj.initialConfig;
    const VTPSettings = chunk.VTPSettings;
    assertPositive(VTPSettings.deltaZ, 'Layer thickness (deltaZ)');
    // The layers of a model are stacked at its own layer thickness, whichever extruder prints a
    // chunk: a sensing chunk's settings carry their own deltaZ, which is not what the slices are
    // spaced by and would give its layers the wrong numbers.
    const stackDeltaZ = modelObj.toolpathConfig.deltaZ;
    assertPositive(stackDeltaZ, 'Layer thickness (deltaZ)');
    // Layer 0 starts at the bottom of the mesh as it is placed (scaled and rotated), not of its raw geometry.
    const modelHeight = height ?? context.minZ;
    const layerOf = (z: number) => Math.floor((z - modelHeight + LAYER_INDEX_TOLERANCE) / stackDeltaZ);

    // A chunk of supports prints what PrusaSlicer worked out, as it is. Each island counts as
    // part of the foam layer its bottom is in.
    if (chunk.regions[0]?.support) {
        const supportPath: PathPoint[] = [];
        for (const region of chunk.regions) {
            printedRegions.add(region.id);
            const layer = Math.max(0, layerOf(region.height));
            for (const point of region.support!.path) {
                supportPath.push({
                    ...point,
                    point: point.point.clone().add(modelObj.mesh.position),
                    preGcode: point.preGcode && [...point.preGcode],
                    layer,
                });
            }
        }
        return supportPath;
    }

    const initialOffset = modelObj.initialOffset;
    let count = 0;
    const isFirstChunkPrinted = printedRegions.size === 0;
    const ramp = context.spacingRamp ?? { minZ: context.minZ, maxZ: context.maxZ };
    const totalHeight = ramp.maxZ - ramp.minZ;

    for (const region of chunk.regions) {
        printedRegions.add(region.id);
        const useInitial = !region.shell && layerOf(region.height) < initialConfig.initialFoamLayerCount;
        const configToUse = useInitial ? initialConfig : VTPSettings;

        // Vertical gradient for deltaL: bottom of the stack = deltaL, top = deltaLEnd.
        let heightPercent = 0;
        if (totalHeight > 0) {
            heightPercent = Math.min(1, Math.max(0, (region.height - ramp.minZ) / totalHeight));
        }
        const currentDeltaL = configToUse.deltaL + heightPercent * (configToUse.deltaLEnd - configToUse.deltaL);

        let path: PathPoint[];
        if (region.shell) {
            let shellStart = count === 0 //switch to relative (model) coordinates
                ? lastLayerEndPoint.clone().sub(modelObj.mesh.position)
                : lastLayerEndPoint;
            path = [];
            if (!isFirstChunkPrinted && chunk.dependentRegions?.size) { //ironing pass: retrace the shell loops
                path = makeShellPath(region, shellStart);
                path.forEach(p => p.ironing = !p.travel);
                if (path.length) {
                    shellStart = path[path.length - 1].point;
                    path[0].debug = "IRONING START";
                    path[path.length - 1].debug = "IRONING END";
                }
            }
            pushAll(path, makeShellPath(region, shellStart));
        } else {
            assertPositive(currentDeltaL, 'Line spacing (deltaL)');
            const edot = useInitial ? initialConfig.edot : VTPSettings.Edot;

            // The initial layers are printed inside the region offset by `initialOffset`, and foam
            // inside walls is kept a coil's radius away from them, at every height of the layer.
            // The whole region is offset at once (outer and holes together), so a region that
            // splits apart prints every piece, and holes that grow into the wall are clipped against it.
            const walls = foamWalls(region, modelObj, context, modelHeight, VTPSettings, layerHeights.threadDiameters);
            const { pieces } = foamFill(region, useInitial ? initialOffset : 0, walls);
            const isOffset = pieces.length !== 1 || pieces[0].outer !== region.contour;

            path = [];
            // Like the shell above: the regions are in model coordinates, and the point the first
            // one starts from is still where the head is on the bed.
            let pieceStart = count === 0
                ? lastLayerEndPoint.clone().sub(modelObj.mesh.position)
                : lastLayerEndPoint;
            for (const piece of pieces) {
                if (piece.outer.length < 3) {
                    continue;
                }

                let piecePath: PathPoint[];
                if (VTPSettings.useFermatSpirals) {
                    const insetContoursRoot = generateInsetContourTree(piece.outer, piece.holes, currentDeltaL);
                    piecePath = connectIsocontours(insetContoursRoot, currentDeltaL, pieceStart, edot);
                } else {
                    // The infill is cut from the offset boundary, so the scan lines actually stop at it.
                    const boundaryBVH = isOffset
                        ? buildSliceRegionBVH(getBoundarySegments(piece.outer, piece.holes))
                        : region.BVH;
                    piecePath = generateRectilinearInfillWithHoles(boundaryBVH, piece.outer, currentDeltaL, scanX, pieceStart, edot);
                }

                if (!piecePath.length) {
                    continue;
                }
                // Moving from one piece to the next must not extrude across the gap between them.
                piecePath[0].travel = true;
                pieceStart = piecePath[piecePath.length - 1].point;
                pushAll(path, piecePath);
            }
            if (!VTPSettings.useFermatSpirals) {
                scanX = !scanX;
            }
        }

        if (!path.length) {
            continue;
        }

        // Every point of the region is on the same layer of the model's stack. A shell region is
        // sliced finer than the foam; it counts as part of the foam layer it sits in.
        const layer = layerOf(region.height);
        // Sensing regions are the ones on another extruder than the foam's (see Printer.getVTPSettings).
        const foamFeature = useInitial ? FEATURE.initialFoam : region.extruder !== 0 ? FEATURE.sensingFoam : FEATURE.foam;
        for (const point of path) {
            point.layer = layer;
            if (!point.travel) {
                point.feature = region.shell ? (point.ironing ? FEATURE.ironing : point.feature ?? FEATURE.shell) : foamFeature;
            }
        }

        const prevPathLen = chunkPath.length;
        pushAll(chunkPath, path);
        chunkPath[prevPathLen].travel = true;

        lastLayerEndPoint = chunkPath[chunkPath.length - 1].point;
        count++;
    }

    if (!chunkPath.length) {
        return chunkPath;
    }
    chunkPath[0].travel = true;

    chunkPath = fillToolpath(chunkPath, fillDist);

    if (chunk.shell) {
        const shellLayerHeight = context?.shellLayerHeight ?? layerHeights.shellLayerHeight;
        for (const point of chunkPath) {
            point.point.add(modelObj.mesh.position);
            point.point.z += shellLayerHeight;
            if (!point.travel) {
                point.layerHeight = shellLayerHeight;
            }
        }
        return chunkPath;
    }

    // Each chunk is printed by a single extruder, so its thread diameter sets H = H* d.
    const extruder = chunk.regions[0]?.extruder ?? 0;
    const threadDiameter = layerHeights.threadDiameters[extruder] ?? layerHeights.threadDiameters[0];
    const stack: LayerStack = {
        meshPosition: modelObj.mesh.position,
        deltaZ: modelObj.toolpathConfig.deltaZ,
        curveAugment: modelObj.toolpathConfig.curveAugment,
        totalLayers: modelObj.toolpathConfig.initialFoamLayerCount + initialConfig.initialFoamLayerCount,
        flatLayerZOffset: modelObj.toolpathConfig.flatLayerZOffset,
        augmentSamplePoints: modelObj.augmentSamplePoints,
    };
    const usesInitialMaterial = initialConfig.initialFoamLayerCount > 0;

    // Resolve H*, V* and Edot for every point, then finish off its height.
    for (const point of chunkPath) {
        const useInitial = layerOf(point.point.z) < initialConfig.initialFoamLayerCount;
        const configToUse = useInitial ? initialConfig : VTPSettings;
        const hStar = useInitial ? initialConfig.hStar : VTPSettings.H_star;
        const vStar = useInitial ? initialConfig.vStar : VTPSettings.V_Star;

        const percent = gradientPercent(point.point.x, point.point.y, point.point.z, modelObj, context);

        point.hStar = hStar + percent * (configToUse.hStarEnd - hStar);
        point.vStar = vStar + percent * (configToUse.vStarEnd - vStar);
        point.edot = useInitial ? initialConfig.edot : VTPSettings.Edot;
        point.deltaZ = configToUse.deltaZ;
        point.deltaL = configToUse.deltaL;
        if (usesInitialMaterial) {
            point.initialMaterial = useInitial;
        }
        point.point.add(modelObj.mesh.position);

        applyLayerHeight(point, threadDiameter, stack, layerHeights.surface);
    }

    return chunkPath;
}


/**
 * What the chunk builder needs to know about how a foam region is printed: how low the nozzle
 * gets over it, and how far its coils reach to the side of the nozzle's path. Both follow from
 * the range of H* its points can get (H = H* d): the smallest for the nozzle height, the largest
 * for the coils, which grow with H*. Which settings apply is worked out the way makeChunkPath
 * does for each point.
 *
 * @param {SliceRegion} region The foam region.
 * @param {EverydayModel} modelObj The model the region is part of, for its initial layers.
 * @param {number} layerZeroHeight The slice height layer 0 starts at, in the region's coordinates.
 * @param {VTPSettings} vtpSettings The settings of the extruder that prints the region.
 * @param {number[]} threadDiameters The thread diameter of each extruder (by index).
 * @returns {{ nozzleHeight: number, reach: number }} The nozzle's lowest height above the
 *          region's slice plane, and how far the foam reaches past the nozzle's path (both mm).
 */
function foamClearance(
    region: SliceRegion,
    modelObj: EverydayModel,
    layerZeroHeight: number,
    vtpSettings: VTPSettings,
    threadDiameters: number[],
): { nozzleHeight: number; reach: number } {
    const [start, end] = foamHStarRange(region, modelObj, layerZeroHeight, vtpSettings);
    const threadDiameter = threadDiameters[region.extruder] ?? threadDiameters[0];
    return {
        nozzleHeight: Math.min(start, end) * threadDiameter,
        reach: coilReach(Math.max(start, end), threadDiameter),
    };
}


/**
 * The H* a foam region's gradient runs between: its initial settings on an initial layer, the
 * extruder's otherwise. Which one applies is worked out the way makeChunkPath does for each point.
 *
 * @param {SliceRegion} region The foam region.
 * @param {EverydayModel} modelObj The model the region is part of, for its initial layers.
 * @param {number} layerZeroHeight The slice height layer 0 starts at, in the region's coordinates.
 * @param {VTPSettings} vtpSettings The settings of the extruder that prints the region.
 * @returns {[number, number]} H* at the start of the gradient and at its end.
 */
function foamHStarRange(
    region: SliceRegion,
    modelObj: EverydayModel,
    layerZeroHeight: number,
    vtpSettings: VTPSettings,
): [number, number] {
    const initialConfig = modelObj.initialConfig;
    const layer = Math.floor((region.height - layerZeroHeight + LAYER_INDEX_TOLERANCE) / modelObj.toolpathConfig.deltaZ);
    return layer < initialConfig.initialFoamLayerCount
        ? [initialConfig.hStar, initialConfig.hStarEnd]
        : [vtpSettings.H_star, vtpSettings.hStarEnd];
}


/**
 * How far along its gradient a point of a model's foam is: 0 where H* and V* have their start
 * values, 1 where they have their end values.
 *
 * @param {number} x The point's x, in model-local coordinates.
 * @param {number} y The point's y, in model-local coordinates.
 * @param {number} z The height of the slice the point is on.
 * @param {EverydayModel} modelObj The model, for its SVG gradient.
 * @param {ModelContext} context What the gradient is stretched over.
 * @returns {number} The position along the gradient, from 0 to 1.
 */
function gradientPercent(x: number, y: number, z: number, modelObj: EverydayModel, context: ModelContext): number {
    if (context.verticalGradient) {
        const { minZ, maxZ } = context.verticalGradient;
        return maxZ > minZ ? Math.min(1, Math.max(0, (z - minZ) / (maxZ - minZ))) : 0;
    }
    // The SVG gradient is stretched over the whole model, so neighbouring chunks agree on it.
    const gradient = modelObj.gradient;
    const { min, max } = context.gradientBounds;
    const width = max.x - min.x;
    const height = max.y - min.y;
    // A model with no width in x or y has nothing to stretch the gradient over.
    const scaledX = width > 0 ? ((x - min.x) / width) * gradient.width : 0;
    const scaledY = height > 0 ? ((y - min.y) / height) * gradient.height : 0;
    const sampledColor = gradient.sampleColor(scaledX, scaledY);
    // Black is 1 white is 0
    return 1 - (sampledColor.r + sampledColor.g + sampledColor.b) / (3 * 255);
}


/** How a foam region's path keeps its coils off the walls around it. */
interface FoamWalls {
    /**
     * How far in from the region's edge the path is moved, so that the coils end at the wall at
     * the bottom of the layer instead of landing on it (mm).
     */
    inset: number;
    /**
     * Where the walls higher up in the layer lean over its foam, up to the middle of their
     * innermost line (see ModelContext.wallOverhangs).
     */
    overhang?: PolygonWithHoles[];
    /** How far (mm) the path keeps from `overhang`: a coil's radius and half a wall line. */
    overhangGap: number;
}

/**
 * How a foam region's path keeps its coils off the walls around it. The coils are as large as the
 * largest H* gives anywhere along the edge, so where the gradient lowers H* the foam stops a
 * little short of the wall.
 *
 * @param {SliceRegion} region The foam region.
 * @param {EverydayModel} modelObj The model the region is part of.
 * @param {ModelContext} context The model's placement, and where its walls are.
 * @param {number} layerZeroHeight The slice height layer 0 starts at, in the region's coordinates.
 * @param {VTPSettings} vtpSettings The settings of the extruder that prints the region.
 * @param {number[]} threadDiameters The thread diameter of each extruder (by index).
 * @returns {FoamWalls | undefined} Undefined for a shell, and for a model printed without walls.
 */
function foamWalls(
    region: SliceRegion,
    modelObj: EverydayModel,
    context: ModelContext,
    layerZeroHeight: number,
    vtpSettings: VTPSettings,
    threadDiameters: number[],
): FoamWalls | undefined {
    if (region.shell || context.wallGap === undefined) {
        return undefined;
    }
    const [start, end] = foamHStarRange(region, modelObj, layerZeroHeight, vtpSettings);
    let hStar = start;
    if (end !== start) {
        for (const ring of [region.contour, ...region.holes]) {
            for (let i = 0; i < ring.length; i++) {
                const from = ring[i];
                const to = ring[(i + 1) % ring.length];
                const steps = Math.max(1, Math.ceil(Math.hypot(to.x - from.x, to.y - from.y) / WALL_GRADIENT_SAMPLE_SPACING));
                for (let s = 0; s < steps; s++) {
                    const t = s / steps;
                    const percent = gradientPercent(
                        from.x + (to.x - from.x) * t, from.y + (to.y - from.y) * t, region.height, modelObj, context);
                    hStar = Math.max(hStar, start + percent * (end - start));
                }
            }
        }
    }
    const threadDiameter = threadDiameters[region.extruder] ?? threadDiameters[0];
    const layer = Math.floor((region.height - layerZeroHeight + LAYER_INDEX_TOLERANCE) / modelObj.toolpathConfig.deltaZ);
    return {
        inset: coilWallInset(hStar, threadDiameter, context.wallGap),
        overhang: context.wallOverhangs?.get(layer),
        overhangGap: coilDiameter(hStar, threadDiameter) / 2 + (context.wallLineWidth ?? 0) / 2,
    };
}


/** The area a foam region's infill is laid in, and how far that was moved in from the region's walls. */
interface FoamFill {
    pieces: PolygonWithHoles[];
    /** The wall inset the pieces were made with: 0 when the region is too small to take one. */
    wallInset: number;
}

/** The last fill worked out for each region: the chunk builder and the path generator both ask. */
const foamFillCache = new WeakMap<SliceRegion, { offset: number; walls: FoamWalls | undefined; fill: FoamFill }>();

/**
 * The area a foam region's infill is laid in: the region grown by `offset` (the initial layers'
 * own offset), shrunk by the wall inset, and kept a coil's radius from where the walls higher up
 * in the layer lean over it. A region the wall inset would leave nothing of keeps its foam and
 * gives up the inset instead, as there is no room in it for coils that miss the walls. One that
 * only the leaning walls would leave nothing of keeps the inset and gives up keeping clear of them.
 *
 * @param {SliceRegion} region The foam region.
 * @param {number} offset How much to grow the region by (negative to shrink it), walls aside.
 * @param {FoamWalls | undefined} walls How to keep the coils off the walls (see foamWalls).
 * @returns {FoamFill} The pieces to fill, and the wall inset they were made with.
 */
function foamFill(region: SliceRegion, offset: number, walls: FoamWalls | undefined): FoamFill {
    const cached = foamFillCache.get(region);
    if (cached && cached.offset === offset && cached.walls?.inset === walls?.inset
        && cached.walls?.overhangGap === walls?.overhangGap && cached.walls?.overhang === walls?.overhang) {
        return cached.fill;
    }

    const grown = (): PolygonWithHoles[] =>
        offset ? offsetRegion(region.contour, region.holes, offset) : [{ outer: region.contour, holes: region.holes }];
    let fill: FoamFill | undefined;
    if (walls && (walls.inset > 0 || walls.overhang)) {
        let pieces = walls.inset > 0
            ? offsetRegion(region.contour, region.holes, offset - walls.inset).filter(piece => piece.outer.length >= 3)
            : grown();
        if (pieces.length && walls.overhang) {
            const clear = keepAwayFrom(pieces, walls.overhang, walls.overhangGap, WALL_OVERHANG_NOISE)
                .filter(piece => piece.outer.length >= 3);
            if (clear.length) {
                pieces = clear;
            }
        }
        if (pieces.length) {
            fill = { pieces, wallInset: walls.inset };
        }
    }
    fill ??= { pieces: grown(), wallInset: 0 };

    foamFillCache.set(region, { offset, walls, fill });
    return fill;
}


/**
 * How far a foam region's foam reaches past the region's own edge: its coils' reach, less what
 * its path is moved in from the walls, plus what its initial layers are grown by.
 *
 * @param {SliceRegion} region The foam region.
 * @param {EverydayModel} modelObj The model the region is part of.
 * @param {ModelContext} context The model's placement, and how far its foam regions are from its walls.
 * @param {number} layerZeroHeight The slice height layer 0 starts at, in the region's coordinates.
 * @param {VTPSettings} vtpSettings The settings of the extruder that prints the region.
 * @param {number[]} threadDiameters The thread diameter of each extruder (by index).
 * @returns {number} The distance (mm) from the region's edge to the edge of its foam.
 */
function foamReach(
    region: SliceRegion,
    modelObj: EverydayModel,
    context: ModelContext,
    layerZeroHeight: number,
    vtpSettings: VTPSettings,
    threadDiameters: number[],
): number {
    const layer = Math.floor((region.height - layerZeroHeight + LAYER_INDEX_TOLERANCE) / modelObj.toolpathConfig.deltaZ);
    const offset = layer < modelObj.initialConfig.initialFoamLayerCount ? modelObj.initialOffset : 0;
    const walls = foamWalls(region, modelObj, context, layerZeroHeight, vtpSettings, threadDiameters);
    const reach = foamClearance(region, modelObj, layerZeroHeight, vtpSettings, threadDiameters).reach;
    // Where the foam keeps clear of a leaning wall it reaches less far; the largest reach counts.
    return reach - foamFill(region, offset, walls).wallInset + Math.max(0, offset);
}


/**
 * Works out, for each foam layer of a model printed with walls, where its walls lean over the
 * layer's foam (see ModelContext.wallOverhangs).
 *
 * Only walls printed before the foam count, as only they are there for its coils to land on. A
 * wall is printed before the foam while it stands on the wall below it all the way down to the
 * bottom of the layer. One that rests on the foam anywhere (see shellRestsOnRegion), such as a
 * wall steeper than about 60° or the first wall of a part that starts on top of the foam, waits
 * for the foam, and so does every wall built on it; the foam under it is left where it is.
 *
 * @param {RegionNode[]} roots The roots of the model's region tree.
 * @param {(z: number) => number} layerOf The foam layer a slice height is in.
 * @param {number} wallLean How far (mm) to the side of a shell line the one above it may be and
 *                          still stand on it.
 * @returns {Map<number, PolygonWithHoles[]>} The overhang of each layer that has one, by layer number.
 */
function findWallOverhangs(
    roots: RegionNode[],
    layerOf: (z: number) => number,
    wallLean: number,
): Map<number, PolygonWithHoles[]> {
    // Every shell region, by the foam layer it is in. The tree is walked with a stack: the shell
    // regions are one long chain.
    const shellsByLayer = new Map<number, RegionNode[]>();
    const stack = [...roots];
    while (stack.length) {
        const node = stack.pop()!;
        pushAll(stack, node.children);
        if (!node.shell || !node.region.wall) {
            continue;
        }
        const layer = layerOf(node.region.height);
        const list = shellsByLayer.get(layer);
        if (list) list.push(node); else shellsByLayer.set(layer, [node]);
    }

    const near = (a: SliceRegion, b: SliceRegion) =>
        a.bounds.min.x - wallLean <= b.bounds.max.x && a.bounds.max.x + wallLean >= b.bounds.min.x &&
        a.bounds.min.y - wallLean <= b.bounds.max.y && a.bounds.max.y + wallLean >= b.bounds.min.y;

    const overhangs = new Map<number, PolygonWithHoles[]>();
    for (const [layer, nodes] of shellsByLayer) {
        // One slice per height, from the bottom of the layer up; each holds one region per outline.
        nodes.sort((a, b) => a.region.height - b.region.height);
        const slices: RegionNode[][] = [];
        for (const node of nodes) {
            const last = slices[slices.length - 1];
            if (last && node.region.height - last[0].region.height < LAYER_INDEX_TOLERANCE) last.push(node); else slices.push([node]);
        }
        if (slices.length < 2) {
            continue;
        }

        let standing = slices[0];
        const above: ShellWall[] = [];
        for (const slice of slices.slice(1)) {
            const below = standing;
            standing = slice.filter(node => !node.shellDependentRegions?.size && below.some(other => near(other.region, node.region)));
            if (!standing.length) {
                break;
            }
            for (const node of standing) above.push(node.region.wall!);
        }
        const overhang = wallOverhang(slices[0].map(node => node.region.wall!), above);
        if (overhang.length) {
            overhangs.set(layer, overhang);
        }
    }
    return overhangs;
}


/**
 * A stretch of path printed once between the chunks of a tree: after every chunk that starts
 * below a height, and before the first one that starts at or above it (or at the end of the path
 * if there is none). The chunks after it are approached from where it ends.
 */
interface PathInterlude {
    /** The slice height (model-local, like a region's) that the chunks after it start at or above. */
    beforeHeight: number;
    /**
     * Builds it from the path printed so far.
     *
     * @param printed - Every point so far, purge tower and approach moves included.
     * @returns The points to add. Empty for none.
     */
    make(printed: PathPoint[]): PathPoint[];
}

/**
 * The extra layers on top of a curve augment's stack: copies of the stack's top layer, each one
 * layer thickness above the last. The top layer is picked by its number, not by height: its
 * points are only all at one height when it is flat and printed at a single H*.
 *
 * @param {PathPoint[]} modelPoints The model's points printed so far, in order, without the
 *                                  purge tower and the moves to and from it.
 * @param {number} layerCount How many layers the stack has. Points on a higher layer (bumps) sit
 *                            above the stack and are not part of it.
 * @param {number} deltaZ The layer thickness (mm).
 * @returns {PathPoint[]} The copies in print order. Empty if nothing of the stack was printed.
 */
function makeExtraFlatLayers(modelPoints: PathPoint[], layerCount: number, deltaZ: number): PathPoint[] {
    let topLayer = -Infinity;
    for (const tp of modelPoints) {
        if (tp.layer !== undefined && tp.layer < layerCount && tp.layer > topLayer) {
            topLayer = tp.layer;
        }
    }
    const topLayerPoints = modelPoints.filter(tp => tp.layer === topLayer);

    const copies: PathPoint[] = [];
    for (let layer = 1; layer <= CURVE_AUGMENT_EXTRA_FLAT_LAYERS; layer++) {
        topLayerPoints.forEach((point, i) => {
            const copy: PathPoint = {
                ...point,
                debug: undefined,
                layer: topLayer + layer,
                point: new THREE.Vector3(point.point.x, point.point.y, point.point.z + layer * deltaZ),
            };
            if (i === 0) {
                // Nothing is extruded on the way back to where the layer starts.
                copy.travel = true;
            }
            copies.push(copy);
        });
    }
    return copies;
}

/**
 * Makes a toolpath that minimizes travel movements given a tree of printable chunk regions.
 * Expects the roots to have a modelObj object.
 *
 * Chunks are printed one after the other in a loop (rather than by recursion), and the finished
 * path is filled with intermediate points once at the end.
 *
 * @param {ChunkNode[]} roots The root nodes of the chunk tree. Emptied as the chunks are printed.
 * @param {THREE.Vector3} startPoint It will try to start the print as close to this point as possible.
 * @param {Set<string>} printedRegions The ids of the regions printed so far.
 * @param {number | undefined} modelHeight The height layer 0 starts at, in model-local coordinates.
 *                                         Leave undefined to use the bottom of each model's transformed mesh.
 * @param {LayerHeights} layerHeights Passed straight through to makeChunkPath, so that each chunk's points carry their real heights by the time the travel moves between chunks are worked out.
 * @param {PurgeTowerSpec} [purgeTower] The purge tower to build alongside the print. Leave out for no tower.
 * @param {number} purgeTowerStartHeight How tall the purge tower already is (mm), e.g. from a model printed before this one.
 * @param {PathInterlude} [interlude] A stretch of path to print once between the chunks.
 * @param {number} crossObjectsAbove The lowest height (mm) the head may cross at when it goes
 *                                   from one object's chunk to another's, e.g. above parts printed
 *                                   before this toolpath. Moves within one object ignore it.
 * @returns {PathPoint[]} The toolpath that minimizes travel movements as a list of points.
 */
function makeChunkTreePath(
    roots: ChunkNode[],
    startPoint: THREE.Vector3,
    printedRegions: Set<string>,
    modelHeight: number | undefined,
    layerHeights: LayerHeights,
    purgeTower?: PurgeTowerSpec,
    purgeTowerStartHeight: number = 0,
    interlude?: PathInterlude,
    crossObjectsAbove: number = -Infinity,
): PathPoint[] {
    const toolpath: PathPoint[] = [];
    let lastPoint = startPoint;
    // The object the last chunk belonged to. Undefined before the first chunk.
    let lastObjectId: number | undefined = undefined;
    // Whether the next chunk's first layer scans the x or y axis. Only applies to rectilinear paths.
    let scanX = false;
    // The extruder that is currently picked, so chunks that need it are preferred over ones that
    // would force a tool change.
    let currentExtruder: number | undefined = undefined;
    let purgeTowerHeight = purgeTowerStartHeight;

    /** Replaces a chunk in the list of roots by its children, which become printable. */
    const replaceByChildren = (index: number) => {
        const chunk = roots[index];
        chunk.children.forEach(child => {
            child.modelObj = chunk.modelObj;
        });
        roots.splice(index, 1, ...chunk.children);
    };

    /** Adds the interlude to the path, the one time it is asked for. */
    let interludePlayed = false;
    const playInterlude = () => {
        if (!interlude || interludePlayed) return;
        interludePlayed = true;
        const extra = interlude.make(toolpath);
        if (!extra.length) return;
        pushAll(toolpath, extra);
        const last = extra[extra.length - 1];
        lastPoint = last.point;
        // Its points name their own tools; the next chunk starts from the one it ended with.
        currentExtruder = last.extruder ?? currentExtruder;
    };

    while (roots.length) {
        // A chunk without regions has nothing to print or to measure distances to.
        const emptyIndex = roots.findIndex(root => !root.regions.length);
        if (emptyIndex !== -1) {
            replaceByChildren(emptyIndex);
            continue;
        }

        const isBlocked = (chunk: ChunkNode) => chunk.shell && [...(chunk.dependentRegions ?? [])].some(id => !printedRegions.has(id));
        const unblockedIndices = roots.map((_, i) => i).filter(i => !isBlocked(roots[i]));
        const eligibleIndices = unblockedIndices.length ? unblockedIndices : roots.map((_, i) => i);

        let lowestHeight = Infinity;
        for (const i of eligibleIndices) {
            lowestHeight = Math.min(lowestHeight, roots[i].regions[0].height);
        }

        // Everything below the interlude is printed: it goes in here, and the chunks above it
        // are approached from where it ends.
        if (interlude && lowestHeight >= interlude.beforeHeight) {
            playInterlude();
        }
        // Until then, only what is below the interlude may be printed.
        const beforeInterlude = interlude && !interludePlayed
            ? eligibleIndices.filter(i => roots[i].regions[0].height < interlude.beforeHeight)
            : eligibleIndices;

        // The chunks of the earliest round go first, in any order. buildChunkForest relies on
        // this: it only keeps the nozzle and the head clear of what is printed in a later round.
        let earliestRound = Infinity;
        for (const i of beforeInterlude) {
            earliestRound = Math.min(earliestRound, roots[i].order);
        }
        const printableChunkIndices = beforeInterlude.filter(i => roots[i].order <= earliestRound);

        const shellIndices = printableChunkIndices.filter(i => roots[i].shell);
        const pool = shellIndices.length ? shellIndices : printableChunkIndices;

        const sameExtruderIndices = pool.filter(
            i => roots[i].regions[0].extruder === currentExtruder
        );
        const candidateIndices = sameExtruderIndices.length ? sameExtruderIndices : pool;

        // for now it just prints the closest one. In the future can make hamiltonian path to find the most efficient path.
        let printIndex = candidateIndices[0];
        let lowestDist = Infinity;
        for (const i of candidateIndices) {
            const dist = contourDistToPoint(lastPoint.clone().sub(roots[i].modelObj!.mesh.position), roots[i].regions[0].contour);
            if (dist < lowestDist) {
                lowestDist = dist;
                printIndex = i;
            }
        }

        const chunk = roots[printIndex];
        const printExtruder = chunk.regions[0].extruder;
        const chunkPath = makeChunkPath(chunk, lastPoint, printedRegions, modelHeight, scanX, TOOLPATH_FILL_DISTANCE, layerHeights);
        const objectId = chunk.modelObj!.objectId;
        chunkPath.forEach(p => {
            p.extruder = printExtruder;
            p.objectId = objectId;
        });
        if (chunkPath.length) {
            chunkPath[0].debug = `NEW CHUNK. Min: ${chunk.regions[0].height}, MAX: ${chunk.regions[chunk.regions.length-1].height}, shell ${chunk.shell}, extruder ${printExtruder}, scanX ${scanX}` + (chunkPath[0].debug ? " | " + chunkPath[0].debug : "");
        }

        if (chunk.regions.length % 2 === 1) {
            scanX = !scanX;
        }

        let towerPath: PathPoint[] = [];
        if (purgeTower && chunkPath.length) {
            let chunkTopZ = -Infinity;
            for (const point of chunkPath) {
                if (point.point.z > chunkTopZ) {
                    chunkTopZ = point.point.z;
                }
            }

            const levelHeight = Math.max(purgeTowerHeight, chunkTopZ); //go at least as far as the top of the chunk
            const toolChanging = currentExtruder !== undefined && printExtruder !== currentExtruder;

            const block = makePurgeTowerBlock(
                toolChanging ? currentExtruder! : printExtruder,
                purgeTowerHeight,
                toolChanging ? Math.max(levelHeight, purgeTowerHeight + purgeTower.layerHeight) : levelHeight,
                lastPoint,
                purgeTower,
            );

            towerPath = block.path;
            purgeTowerHeight = block.height;
        }

        pushAll(toolpath, towerPath);
        if (chunkPath.length) {
            // Going over to another object, the head may pass over parts printed before this
            // toolpath (a regular print between the two): it crosses above them.
            const floor = lastObjectId !== undefined && objectId !== lastObjectId ? crossObjectsAbove : -Infinity;
            const approach = approachTravelPoints(
                towerPath.length ? towerPath[towerPath.length - 1].point : lastPoint,
                chunkPath[0],
                floor,
            );
            approach[approach.length - 1].extruder = printExtruder; // the swap happens here, above the bed and after the purge
            pushAll(toolpath, approach);
            lastObjectId = objectId;
        }

        replaceByChildren(printIndex);

        pushAll(toolpath, chunkPath);

        if (chunkPath.length) {
            lastPoint = chunkPath[chunkPath.length - 1].point;
        } else if (towerPath.length) {
            lastPoint = towerPath[towerPath.length - 1].point;
        }
        currentExtruder = printExtruder;
    }
    // No chunk was above it: it ends the path.
    playInterlude();

    return fillToolpath(toolpath, TOOLPATH_FILL_DISTANCE);
}


/**
 * Given a matrix of points, returns a matrix of gradient values matching
 * the shape of the inputted matrix.
 * 
 * @param {THREE.Vector3[][]} pointMatrix The sorted matrix of points, with columns having constant x values.
 * @returns {THREE.Vector2[][]} The constructed gradient matrix.
 */
function makeGradientMatrix(
    pointMatrix: THREE.Vector3[][],
): THREE.Vector2[][] {
    const gradientMatrix: THREE.Vector2[][] = [];
    for (let i = 0; i < pointMatrix.length; i++) {
        const column = pointMatrix[i];
        let nextColumn: THREE.Vector3[];
        if (i >= pointMatrix.length - 1) {
            nextColumn = pointMatrix[i - 1];
        } else {
            nextColumn = pointMatrix[i + 1];
        }

        gradientMatrix.push([]);
        // A slope needs a neighbour in both directions: a lone column, or a column with a single
        // point, gets no gradients, so its points are kept without a steepness check.
        if (column.length <= 1 || !nextColumn || !nextColumn.length) {
            continue;
        }

        const columnDist = Math.abs(column[0].x - nextColumn[0].x);
        for (let j = 0; j < column.length; j++) {
            const point = column[j];
            let nextPoint: THREE.Vector3;
            if (j >= column.length - 1) {
                nextPoint = column[j - 1];
            } else {
                nextPoint = column[j + 1];
            }
            const yGradient = (nextPoint.z - point.z) / (nextPoint.y - point.y);

            let closestPointIndex = 0;
            let closestDist = Infinity;
            for (let k = 0; k < nextColumn.length; k++) {
                const otherPoint = nextColumn[k];
                const yDist = Math.abs(point.y - otherPoint.y);
                if (yDist < closestDist) {
                    closestDist = yDist;
                    closestPointIndex = k;
                }
            }

            if (closestDist > 1.5 * columnDist && i > 0 && i < pointMatrix.length - 1) {
                nextColumn = pointMatrix[i - 1];
                closestPointIndex = 0;
                closestDist = Infinity;
                for (let k = 0; k < nextColumn.length; k++) {
                    const otherPoint = nextColumn[k];
                    const yDist = Math.abs(point.y - otherPoint.y);
                    if (yDist < closestDist) {
                        closestDist = yDist;
                        closestPointIndex = k;
                    }
                }
            }

            const xGradient = (nextColumn[closestPointIndex].z - point.z) / (nextColumn[closestPointIndex].x - point.x);
            gradientMatrix[i].push(new THREE.Vector2(xGradient, yGradient));
        }
    }
    return gradientMatrix;
}


/**
 * Gets a copy of a mesh with its transforms applied to it, except position.
 * Position is always (0, 0, 0).
 * 
 * @param {THREE.Mesh} mesh The mesh to copy and apply transforms to.
 * @returns {THREE.Mesh} The copied and transformed mesh.
 */
export function getTransformedMesh(
  mesh: THREE.Mesh,
): THREE.Mesh {
    const position = mesh.position.clone();
    mesh.position.setScalar(0);
    mesh.updateWorldMatrix(true, false);

    const m = mesh.matrix;
    const geo = mesh.geometry.clone();
    geo.applyMatrix4(m);

    const newMesh = new THREE.Mesh(geo, mesh.material);
    mesh.position.set(position.x, position.y, position.z);
    return newMesh;
}


/** Options for {@link generateFoamToolpath}. */
export interface FoamToolpathOptions {
    /**
     * Whether the toolpath starts with a purge line. Left out, it follows the printer's own
     * `purgeLine` setting. Pass false when another toolpath in the same print already primes
     * the nozzle.
     */
    purgeLine?: boolean;
    /**
     * Whether to draw the toolpath in the scene (on the first model's `toolpathVisualizationObject`).
     * Defaults to true. Pass false when the caller draws a bigger toolpath it is part of.
     */
    preview?: boolean;
    /**
     * The lowest height (mm) the head may cross the bed at on its way to the print: above the
     * parts printed earlier in the same file. Left out, only what this toolpath prints counts.
     */
    minimumSafeZ?: number;
    /**
     * The supports of each Foam Print, by object id, in printer coordinates (see
     * sliceFoamSupports). They are printed by the object's support extruder
     * (`supportConfig.supportExtruder`), in turn with the object's foam and walls.
     */
    supports?: Map<number, SupportIslandInput[]>;
    /**
     * The walls, bottom layers and top layers of each Foam Print, by object id, as PrusaSlicer worked them
     * out (see sliceFoamShells). An object without an entry gets the built-in walls: evenly spaced
     * loops one nozzle wide, with no bottom or top layers.
     */
    shells?: Map<number, ShellSlice>;
}

/**
 * Adds a stretch of path that starts somewhere else on the bed, and the moves that get the head
 * there from where the path so far ends: straight up, across TRAVEL_CLEARANCE above everything
 * printed so far (the bed if nothing) and at least at `floor`, and straight down. The stretch's
 * own opening travel is dropped, except its last point, which is where printing starts.
 *
 * @param {PathPoint[]} toolpath The path so far. Added to.
 * @param {PathPoint[]} piece The stretch to add.
 * @param {number} floor The lowest height (mm) to cross at.
 */
function appendFromAbove(toolpath: PathPoint[], piece: PathPoint[], floor: number): void {
    const firstPrint = piece.findIndex(point => !point.travel);
    if (firstPrint === -1) {
        return;
    }
    let printedTop = 0;
    for (const point of toolpath) {
        if (!point.travel && point.point.z > printedTop) printedTop = point.point.z;
    }
    const landing: PathPoint = firstPrint > 0
        ? piece[firstPrint - 1]
        : { point: piece[0].point.clone(), travel: true, role: 'approach' };
    const crossZ = Math.max(floor, printedTop + TRAVEL_CLEARANCE, landing.point.z);

    const from = toolpath.length ? toolpath[toolpath.length - 1].point : undefined;
    if (from && from.z < crossZ) {
        toolpath.push({ point: new THREE.Vector3(from.x, from.y, crossZ), travel: true, role: 'approach' });
    }
    // The tool is named above the bed, as the dropped approach did (see makeChunkTreePath).
    const above: PathPoint = { point: new THREE.Vector3(landing.point.x, landing.point.y, crossZ), travel: true, role: 'approach' };
    const extruder = piece.slice(0, firstPrint + 1).find(point => point.extruder !== undefined)?.extruder;
    if (extruder !== undefined) above.extruder = extruder;
    toolpath.push(above, landing);
    pushAll(toolpath, piece.slice(firstPrint));
}

/**
 * Slices a model for foam printing, using travel slicer outer reductions to reduce travel movements
 * and uses either rectilinear or fermat spiral infill.
 *
 * @param {Visualizer} visualizer The Visualizer instance
 * @param {EverydayModel[]} modelObjs A list of model objects to slice.
 * @param {FoamToolpathOptions} options See {@link FoamToolpathOptions}.
 * @returns {PathPoint[]} The toolpath for the whole plate. Empty if there was nothing to slice.
 * @throws {Error} If a model's parameters cannot be sliced (e.g. a layer thickness of 0) or its
 *                 mesh is not watertight.
 */
export function generateFoamToolpath(
    visualizer: Visualizer,
    modelObjs: EverydayModel[],
    options: FoamToolpathOptions = {},
): PathPoint[] {
    if (!modelObjs.length) {
        return [];
    }

    const printer = visualizer.printer;
    const chunkRoots: ChunkNode[] = [];
    const chunkSources: ChunkSource[] = [];
    let highestStartHeight = -Infinity;
    let boundaryPath: PathPoint[] = [];
    const models = new Map<EverydayModel, ModelContext>();
    // Whether a support is printed by another extruder than the foam's, so tools are changed.
    let supportToolChanges = false;

    modelObjs.forEach(modelObj => {
        assertPositive(modelObj.toolpathConfig.deltaZ, `Layer thickness (deltaZ) of "${modelObj.name}"`);

        // Remove previous visualization
        removeToolpathVisualization(visualizer, modelObj);

        if (modelObj.pointsMesh_sense) {
            visualizer.scene.remove(modelObj.pointsMesh_sense);
            modelObj.pointsMesh_sense.geometry.dispose();
            (modelObj.pointsMesh_sense.material as THREE.Material).dispose();
        }

        if (modelObj.pointsMesh_foam) {
            visualizer.scene.remove(modelObj.pointsMesh_foam);
            modelObj.pointsMesh_foam.geometry.dispose();
            (modelObj.pointsMesh_foam.material as THREE.Material).dispose();
        }

        const transformedMesh = getTransformedMesh(modelObj.mesh);
        transformedMesh.geometry.computeBoundingBox();
        const bbox = transformedMesh.geometry.boundingBox!;
        if (bbox.isEmpty()) {
            return; // a mesh without vertices has nothing to slice
        }

        // Layer indices, the deltaL ramp and the gradient all have to follow the mesh as it is
        // placed (scaled and rotated), not its raw geometry.
        const context: ModelContext = {
            minZ: bbox.min.z,
            maxZ: bbox.max.z,
            gradientBounds: {
                min: new THREE.Vector2(bbox.min.x, bbox.min.y),
                max: new THREE.Vector2(bbox.max.x, bbox.max.y),
            },
        };
        models.set(modelObj, context);

        if (printer.generateBoundary) {
            const boundary = makeBoundaryPath(transformedMesh, modelObj.mesh.position, printer.machine_depth_y, 1, BOUNDARY_OFFSET, false);
            tagBoundary(boundary, modelObj);
            boundaryPath = boundary.concat(boundaryPath);
        }

        // Update parameters for printing
        printer.updateParameters(modelObj.toolpathConfig);

        // --- 1. Slice mesh into layers and extract regions ---
        const deltaZ = modelObj.toolpathConfig.deltaZ;
        const allRegions: SliceRegion[] = [];
        const foamEdgeSpacing = printer.threadDiameter(0);
        const shell = options.shells?.get(modelObj.objectId);
        const { perimeters: wallLoops, layerHeight: shellLayerHeight } = modelObj.shellConfig ?? { ...DEFAULT_FOAM_SHELL_CONFIG, layerHeight: printer.shellLayerHeight };
        assertPositive(shellLayerHeight, `Shell layer height of "${modelObj.name}"`);
        context.shellLayerHeight = shellLayerHeight;
        // The foam rests on the bottom layers the model stands on, so its layers start that much higher.
        const foamStart = shell ? shell.bottomSolidLayers * shell.layerHeight : 0;
        if (foamStart > deltaZ - LAYER_INDEX_TOLERANCE) {
            throw new Error(`The bottom layers of "${modelObj.name}" (${foamStart.toFixed(2)} mm) must be thinner than one foam layer (${deltaZ} mm). Lower Bottom Solid Layers or Shell Layer Height.`);
        }

        // Shells are regular extrusions, sliced at their own layer height.
        let shellLineWidth: number;
        if (shell) {
            shellLineWidth = shell.lineWidth;
            // The foam regions are cut this far inside the inner face of the walls PrusaSlicer made:
            // the room the built-in walls leave, too. It is what the foam's coils have before they
            // are on the wall.
            context.wallGap = foamEdgeSpacing * FOAM_WALL_GAP;
            const { regions, levels } = extractShellRegions(transformedMesh, shell);
            pushAll(allRegions, extractFoamRegionsInShell(transformedMesh, shell, levels, deltaZ, context.wallGap));
            pushAll(allRegions, regions);
        } else {
            shellLineWidth = printer.extruders[0].nozzleDiameter;
            // The foam regions are cut (wallLoops + 1) spacings inside the outline, and the
            // innermost shell line is centred (wallLoops - 1) line widths inside it, so its
            // inner face is half a line width further in. What is between the two is the room the
            // foam's coils have before they are on the wall.
            context.wallGap = Math.max(0, foamEdgeSpacing * (wallLoops + 1) - shellLineWidth * (wallLoops - 0.5));
            for (const { z, segments } of sliceMeshIntoLayers(transformedMesh, deltaZ)) {
                pushAll(allRegions, extractRegionsFromLayer(z, segments, foamEdgeSpacing, wallLoops));
            }
            for (const { z, segments } of sliceMeshIntoLayers(transformedMesh, shellLayerHeight)) {
                pushAll(allRegions, extractShellRegionsFromLayer(z, segments, shellLineWidth, wallLoops));
            }
        }
        context.wallLineWidth = shellLineWidth;

        // A shell line is held up by the line below it as long as it is no more than half its
        // width to the side of it.
        const wallLean = shellLineWidth / 2;
        const regionTree = buildRegionTree(allRegions, deltaZ, wallLean);

        // That inset only keeps the foam off the wall at the bottom of its layer; a wall that leans
        // over the foam is further in higher up in the layer.
        const layerOf = (z: number) => Math.floor((z - bbox.min.z - foamStart + LAYER_INDEX_TOLERANCE) / deltaZ);
        context.wallOverhangs = findWallOverhangs(regionTree, layerOf, wallLean);
        regionTree.forEach(root => {
            const height = root.region.height + modelObj.mesh.position.z
            if (height > highestStartHeight) {
                highestStartHeight = height;
            }
        });

        // The chunks are cut once every model is sliced, as a model next to this one limits how
        // tall they can be. What each model's regions need is kept as it is now: the printer's
        // settings are overwritten by the next model.
        const vtpSettings = [printer.getVTPSettings(0), printer.getVTPSettings(1)];
        const settingsOf = (extruder: number) => vtpSettings[extruder === 0 ? 0 : 1];
        const threadDiameters = printer.extruders.map((_, i) => printer.threadDiameter(i));
        const stackDeltaZ = modelObj.toolpathConfig.deltaZ;
        const minZ = bbox.min.z;

        // The supports PrusaSlicer worked out, moved into the model's own coordinates.
        const islands = options.supports?.get(modelObj.objectId) ?? [];
        const supportExtruder = modelObj.supportConfig?.supportExtruder ?? 0;
        const supportLineWidth = (printer.extruders[supportExtruder] ?? printer.extruders[0]).nozzleDiameter;
        const supportRoots = islands.length
            ? buildSupportRegionTree(islands.map(island => ({
                ...island,
                z: island.z - modelObj.mesh.position.z,
                area: {
                    outer: island.area.outer.map(p => p.clone().sub(modelObj.mesh.position)),
                    holes: island.area.holes.map(hole => hole.map(p => p.clone().sub(modelObj.mesh.position))),
                },
                path: island.path.map(p => ({ ...p, point: p.point.clone().sub(modelObj.mesh.position) })),
            })), supportExtruder)
            : [];
        if (supportRoots.length && supportExtruder !== 0) supportToolChanges = true;

        chunkSources.push({
            roots: [...regionTree, ...supportRoots],
            position: modelObj.mesh.position,
            settings: settingsOf,
            modelObj,
            // A support is printed with the nozzle on top of its layer, like a wall.
            tipOffset: region => region.support
                ? region.support.thickness
                : region.shell
                ? shellLayerHeight
                : foamClearance(region, modelObj, minZ, settingsOf(region.extruder), threadDiameters).nozzleHeight,
            thickness: region => region.support ? region.support.thickness : region.shell ? shellLayerHeight : stackDeltaZ,
            // Foam is as wide as its coils, from a path that is kept away from the walls.
            reach: region => region.support
                ? supportLineWidth / 2
                : region.shell
                ? shellLineWidth / 2
                : foamReach(region, modelObj, context, minZ, settingsOf(region.extruder), threadDiameters),
        });
    });

    pushAll(chunkRoots, buildChunkForest(chunkSources, printer));

    const startPoint = new THREE.Vector3(0, 0, Number.isFinite(highestStartHeight) ? highestStartHeight : 0);
    // Each point's ZOffset is applied in makeChunkPath, where its hStar is resolved. The boundary
    // and purge line are added below on purpose: neither has an hStar to offset by.
    const modelPath = makeChunkTreePath(
        chunkRoots,
        startPoint,
        new Set<string>(),
        undefined,
        {
            threadDiameters: printer.extruders.map((_, i) => printer.threadDiameter(i)),
            shellLayerHeight: printer.shellLayerHeight,
            models,
        },
        // Changing to the support tool and back is what the purge tower is for. A tower placed
        // next to the objects gets its purges once the whole print is known (see
        // addToolChangePurges); only a tower in the corner is built here, alongside the print.
        supportToolChanges && printer.purgeTower && !printer.purgeTowerPosition ? makePurgeTowerSpec(printer) : undefined,
        0,
        undefined,
        options.minimumSafeZ,
    );

    if (!modelPath.length) {
        return [];
    }

    const toolpath: PathPoint[] = [];
    if (options.purgeLine ?? printer.purgeLine) {
        pushAll(toolpath, makePurgeLine(printer));
    }
    // The purge line, each boundary outline and the model are joined by moves across the bed.
    // Each one lifts straight up, crosses above everything printed so far (and minimumSafeZ) and
    // comes straight down where printing starts: crossing at printing height would drag the
    // nozzle through the purge line, a boundary, or a part printed earlier in the same file.
    const pieces: PathPoint[][] = [];
    for (const point of boundaryPath) {
        if (point.travel || !pieces.length) pieces.push([]);
        pieces[pieces.length - 1].push(point);
    }
    pieces.push(modelPath);
    for (const piece of pieces) {
        appendFromAbove(toolpath, piece, options.minimumSafeZ ?? -Infinity);
    }

    if (options.preview ?? true) {
        const visualizationGroup = new THREE.Group();
        visualizeToolpath(toolpath, visualizationGroup, printer.extruders.map(e => e.color), TRAVEL_PREVIEW_COLOR,
            (point, extruder) => printer.moveSpeed(point, extruder));
        visualizer.scene.add(visualizationGroup);
        modelObjs[0].toolpathVisualizationObject = visualizationGroup;
    }
    return toolpath;
}


/**
 * Builds the boundary of a mesh's base, to be printed before the model itself.
 *
 * @param {THREE.Mesh} mesh The mesh to get the boundary of.
 * @param {THREE.Vector3} position The position of the boundary.
 * @param {number} machineDepthY The Y dimension of the print bed.
 * @param {number} layerNum How many layers the boundary should be (work in progress for more than 1).
 * @param {number} offset How far offset the boundary should be.
 * @param {boolean} pause Whether it should park and pause after printing the boundary.
 * @param {number} minimumPauseZ The lowest height (mm) the head may park at for the pause, e.g. clear
 *                               of everything printed before. The top of the mesh plus the travel
 *                               clearance is always respected as well.
 * @returns {PathPoint[]} The boundary's points in print order, followed by the pause point if asked for.
 *                        Empty if the mesh has no base contour and no pause was asked for.
 */
function makeBoundaryPath(
    mesh: THREE.Mesh,
    position: THREE.Vector3,
    machineDepthY: number,
    layerNum: number,
    offset: number,
    pause: boolean,
    minimumPauseZ: number = -Infinity,
): PathPoint[] {
    const expandedContours = generateBoundaryContours(mesh, offset);
    const path: PathPoint[] = [];

    for (let i = 0; i < layerNum; i++) {
        const z = BOUNDARY_FIRST_LAYER_Z + i * BOUNDARY_LAYER_HEIGHT;
        // The contours are printed back to front, each one backwards, as they always have been.
        for (let c = expandedContours.length - 1; c >= 0; c--) {
            const loop = [...expandedContours[c]].reverse();
            if (loop.length < 2) {
                continue;
            }
            // An outline is a closed loop: it ends where it started.
            if (loop[0].distanceTo(loop[loop.length - 1]) > BOUNDS_TOLERANCE) {
                loop.push(loop[0]);
            }
            loop.forEach((pt, k) => {
                const point = pt.clone().add(position);
                point.setZ(z);
                // Nothing is extruded on the way to a contour's first point, be it from the start
                // of the print or from the contour before.
                path.push(k === 0
                    ? { point, travel: true, regularSegment: false, role: 'boundary' }
                    : { point, regularSegment: true, role: 'boundary' });
            });
        }
    }

    if (pause) {
        mesh.geometry.computeBoundingBox();
        const pauseZ = Math.max(mesh.geometry.boundingBox!.max.z + position.z + TRAVEL_CLEARANCE, minimumPauseZ);
        path.push({
            point: new THREE.Vector3(0, machineDepthY, pauseZ),
            travel: true,
            pause: true,
            role: 'approach',
        });
    }

    return path;
}


/**
 * Marks the boundary points of a boundary path as belonging to the model they surround. The
 * pause and travel points around them stay unassigned.
 *
 * @param {PathPoint[]} path A path from makeBoundaryPath. Modified in place.
 * @param {EverydayModel} modelObj The model the boundary surrounds.
 */
function tagBoundary(path: PathPoint[], modelObj: EverydayModel): void {
    for (const point of path) {
        if (point.role === 'boundary') {
            point.objectId = modelObj.objectId;
        }
    }
}


/**
 * Builds the purge line printed once at the start of a print: a couple of passes along the
 * front edge of the bed, one bed margin in from the edges, so it follows the configured bed size.
 *
 * @param {Printer} printer The printer, for its bed size and bed margin.
 * @returns {PathPoint[]} The purge line's points in print order.
 * @throws {Error} If the bed is too small to fit the purge line inside its margins.
 */
export function makePurgeLine(printer: Printer): PathPoint[] {
    const margin = printer.bedMargin;
    const farX = printer.machine_depth - margin;
    const farY = margin + PURGE_LINE_SEPARATION * (PURGE_LINE_COUNT - 1) + 0.001;
    if (!(margin >= 0) || !(farX > margin) || !(farY < printer.machine_depth_y)) {
        throw new Error(
            `The purge line does not fit on a ${printer.machine_depth} x ${printer.machine_depth_y} mm bed ` +
            `with a ${margin} mm margin. Check the machine dimensions or turn the purge line off.`
        );
    }

    const rectangleContour = [
        new THREE.Vector3(margin, margin, PURGE_LINE_Z),
        new THREE.Vector3(farX, margin, PURGE_LINE_Z),
        new THREE.Vector3(farX, farY, PURGE_LINE_Z),
        new THREE.Vector3(margin, farY, PURGE_LINE_Z)
    ];

    const path = generateRectilinearInfill(rectangleContour, PURGE_LINE_SEPARATION, false, new THREE.Vector3(margin, margin, PURGE_LINE_Z));

    return path.map(point => ({
        point: point.point,
        regularSegment: true,
        role: 'purgeLine' as const,
    }));
}


/**
 * Draws a toolpath into a group: its extruding moves coloured by feature, and its travel moves,
 * as one preview (see toolpathPreview.ts). The preview is kept on the group as
 * `userData.preview`, so the preview bar can recolour it and show it layer by layer.
 *
 * @param toolpath The toolpath to draw.
 * @param visualizationGroup The group to draw into.
 * @param printColors The colour of each tool, by tool number.
 * @param travelColor The colour of travel moves.
 * @param speedOf The head speed (mm/min) of the move to a point, for colouring by speed.
 */
export function visualizeToolpath(
    toolpath: PathPoint[],
    visualizationGroup: THREE.Group,
    printColors: number[],
    travelColor: number,
    speedOf?: (point: PathPoint, extruder: number) => number | undefined,
): void {
    if (!toolpath.length) {
        return;
    }
    const preview = buildToolpathPreview(toolpath, { toolColors: printColors, travelColor, speedOf });
    visualizationGroup.add(preview.extrusion, preview.travel);
    visualizationGroup.userData.preview = preview;
}


/** Options for {@link generateAugmentFoamToolpath}. */
export interface AugmentToolpathOptions {
    /**
     * How tall the purge tower already is (mm). When several models are printed in one job the
     * tower is shared, so each model has to continue it from where the previous one stopped.
     */
    purgeTowerStartHeight?: number;
    /**
     * The lowest height (mm) the head may cross the bed at on its way to where this model's
     * toolpath starts, e.g. the top of everything printed before it plus a clearance. The top of
     * this model plus the travel clearance is always respected as well.
     */
    minimumSafeZ?: number;
}

/**
 * Generates foam toolpaths designed to augment EverydayModels based on the model's sampled points.
 *
 * This function performs the following steps:
 * 1. Removes any previous foam toolpath visualization from the scene and disposes its resources.
 * 2. Checks if sample points exist; if none, returns null.
 * 3. Constructs continuous paths from the sample points in either a rectilinear or fermat spiral pattern.
 * 4. Visualizes the generated toolpath.
 *
 * @param visualizer - The Visualizer instance, providing access to the scene and the printer.
 * @param modelObj - The model object, which must include:
 *                   - toolpathSamplePoints: Array<PointCloudPoint>
 *                   - mesh: THREE.Mesh (for positioning)
 * @param options - See {@link AugmentToolpathOptions}.
 * @returns The generated toolpath, or null if there is nothing to print (no sample points, or
 *          every sampled point was too steep).
 * @throws {Error} If a parameter cannot be sliced with (e.g. a layer thickness of 0).
 */
export function generateAugmentFoamToolpath(
    visualizer: Visualizer,
    modelObj: EverydayModel,
    options: AugmentToolpathOptions = {},
): PathPoint[] | null{
    // --- 1. Remove the previous foam toolpath visualization, if it exists.
    removeToolpathVisualization(visualizer, modelObj);

    const printer = visualizer.printer;
    const config = modelObj.toolpathConfig;
    assertPositive(config.deltaZ, 'Layer thickness (deltaZ)');

    const transformedMesh = getTransformedMesh(modelObj.mesh);

    printer.updateParameters(config);

    // With no SVG gradient loaded, a difference between the start and end values is applied as a
    // vertical gradient instead: bottom layer = start values, top layer = end values.
    const hasValidGradient = modelObj.gradient &&
                            modelObj.gradient.width > 1 &&
                            modelObj.gradient.height > 1;
    const hasGradientVariation = (config.hStar !== config.hStarEnd) || (config.vStar !== config.vStarEnd);

    // --- 2. Check if there are sample points available.
    if (!modelObj.toolpathSamplePoints || modelObj.toolpathSamplePoints.length === 0) {
        return null;
    }

    const visualizationGroup = new THREE.Group();

    const samplePointMatrix: PointCloudPoint[][] = [[]];
    let lastX = modelObj.toolpathSamplePoints[0].point.x;
    for (const point of modelObj.toolpathSamplePoints) {
        if (Math.abs(point.point.x - lastX) <= 0.0001) {
            samplePointMatrix[samplePointMatrix.length - 1].push(point);
        } else {
            samplePointMatrix.push([point]);
            lastX = point.point.x;
        }
    }
    for (const column of samplePointMatrix) {
        column.sort((a, b) => a.point.y - b.point.y);
    }

    const samplePointMatrixCopy: THREE.Vector3[][] = [];
    samplePointMatrix.forEach(column => {
        samplePointMatrixCopy.push([]);
        column.forEach(point => {
            samplePointMatrixCopy[samplePointMatrixCopy.length - 1].push(point.point.clone());
        });
    });

    const gradientMatrix = makeGradientMatrix(samplePointMatrixCopy);
    const indicesToRemove: { col: number, row: number }[] = [];

    const gradientThresholdDegrees = config.steepnessThreshold;
    const gradientThreshold = Math.tan(gradientThresholdDegrees * (Math.PI / 180));

    for (let i = 0; i < gradientMatrix.length; i++) {
        const column = gradientMatrix[i];
        for (let j = 0; j < column.length; j++) {
            const gradient = column[j];
            const magnitude = Math.sqrt(Math.pow(gradient.x, 2) + Math.pow(gradient.y, 2));
            if (Math.abs(magnitude) > gradientThreshold) {
                indicesToRemove.push({ col: i, row: j });
            }
        }
    }

    indicesToRemove.sort((a, b) => {
        if (a.col !== b.col) return b.col - a.col;
        return b.row - a.row;
    });

    for (const { col, row } of indicesToRemove) {
        gradientMatrix[col].splice(row, 1);
        samplePointMatrix[col].splice(row, 1);
    }

    const regularPoints: THREE.Vector3[] = [];
    const sensePoints: THREE.Vector3[] = [];
    samplePointMatrix.forEach(col => col.forEach(p =>
        (p.type === 'sense' ? sensePoints : regularPoints).push(p.point)));

    // The sampling grid's step, measured on the points themselves: they may have been sampled
    // before the grid size setting was last changed.
    let gridStep = 0;
    for (let i = 1; i < samplePointMatrixCopy.length; i++) {
        const previous = samplePointMatrixCopy[i - 1][0];
        const current = samplePointMatrixCopy[i][0];
        if (!previous || !current) continue;
        const step = Math.abs(current.x - previous.x);
        if (step > 0.0001 && (gridStep === 0 || step < gridStep)) gridStep = step;
    }
    // On a coarse grid the usual radius would be smaller than the grid's own triangles, and no
    // area at all would be left.
    const alpha = Math.max(POINT_CLOUD_ALPHA, POINT_CLOUD_ALPHA_GRID_STEPS * Math.max(gridStep, config.gridSize));

    // A region needs at least a triangle's worth of points.
    const bumpRegions: SliceRegion[] = [];
    const senseRegions = sensePoints.length >= 3 ? extractRegionsFromPointCloud(sensePoints, alpha, 1) : [];
    // The foam's outline bridges gaps narrower than twice the alpha radius, a small sensing area
    // among them. Cutting the sensing area out keeps the two materials from being laid on top of
    // each other there.
    const foamRegions = subtractRegions(
        regularPoints.length >= 3 ? extractRegionsFromPointCloud(regularPoints, alpha, 0) : [],
        senseRegions,
    );
    const cloudSliceRegions: SliceRegion[] = [...foamRegions, ...senseRegions];

    if (!cloudSliceRegions.length) {
        return null;
    }

    const flatLayerNum = config.additionalCurveLayers;
    const layerCount = config.initialFoamLayerCount + modelObj.initialConfig.initialFoamLayerCount +
                       (config.curveAugment ? flatLayerNum : 0);
    // A curve augment prints its top layer a few more times above the stack (see
    // makeExtraFlatLayers), so bumps start above those layers rather than inside them.
    const bumpBaseLayer = layerCount + (config.curveAugment && layerCount > 0 ? CURVE_AUGMENT_EXTRA_FLAT_LAYERS : 0);

    if (config.generateBumps && !modelObj.bumpMesh) {
        notify('Bumps are switched on but no bump model is loaded, so no bumps were generated.', 'warning');
    } else if (config.generateBumps) {
        assertPositive(config.bumpSpacingX, 'Bump spacing X');
        assertPositive(config.bumpSpacingY, 'Bump spacing Y');
        modelObj.bumpMesh!.scale.setScalar(config.bumpScale);
        const transformedBumpMesh = getTransformedMesh(modelObj.bumpMesh!);

        // Slice the bump models into contours
        const bumpLayers = sliceMeshIntoLayers(transformedBumpMesh, config.deltaZ);
        let bumpContours: THREE.Vector3[][] = [];
        for (const { z, segments } of bumpLayers) {
            const regions = extractRegionsFromLayer(z, segments, printer.extruders[0].nozzleDiameter,0);
            pushAll(bumpContours, regions.map(region => region.contour));
        }
        bumpContours = bumpContours.filter(contour => contour.length > 0);

        bumpContours.sort((a, b) => a[0].z - b[0].z);

        bumpContours = bumpContours.map(contour => fillContour(contour, TOOLPATH_FILL_DISTANCE));

        if (bumpContours.length) {
            // Normalize heights so the bottom is at z = 0
            const firstLayerHeight = bumpContours[0][0].z;
            bumpContours.forEach(contour => contour.forEach(pt => pt.setZ(pt.z - firstLayerHeight)));
        }

        const bumpBounds = cloudSliceRegions.map(sliceRegion => getBounds(sliceRegion.contour, sliceRegion.contour[0].z));

        let max = new THREE.Vector3(-Infinity, -Infinity, 0);
        let min = new THREE.Vector3(Infinity, Infinity, 0);

        bumpBounds.forEach(bound => {
            max = new THREE.Vector3(Math.max(max.x, bound.max.x), Math.max(max.y, bound.max.y), 0);
            min = new THREE.Vector3(Math.min(min.x, bound.min.x), Math.min(min.y, bound.min.y), 0);
        });

        // Get all the points to add bumps at by scanning the model.
        const bumpPoints: THREE.Vector3[] = [];

        const remainderY = (max.y - min.y) % config.bumpSpacingY;
        const remainderX = (max.x - min.x) % config.bumpSpacingX;
        const startY = min.y + remainderY / 2;
        const startX = min.x + remainderX / 2;
        // Stepped by index rather than by repeated addition, so rounding cannot drift or stall.
        for (let iy = 0; startY + iy * config.bumpSpacingY < max.y; iy++) {
            const y = startY + iy * config.bumpSpacingY;
            for (let ix = 0; startX + ix * config.bumpSpacingX < max.x; ix++) {
                const point = new THREE.Vector3(startX + ix * config.bumpSpacingX, y, 0)
                if (cloudSliceRegions.some(region => pointInPolygon(point, region.contour))) {
                    bumpPoints.push(point);
                }
            }
        }

        // Add the bump contours to every point we want to add a bump at.
        const bumpHeight = bumpBaseLayer * config.deltaZ;
        bumpPoints.forEach(p => {
            // Use .some so we can break by returning true
            bumpContours.some(contour => {
                const bumpContour = contour.map(contourPt => contourPt.clone().add(new THREE.Vector3(p.x, p.y, bumpHeight))).filter(
                    p => cloudSliceRegions.some(region => pointInPolygon(p, region.contour)));

                if (bumpContour.length > 2) {
                    const segments = getBoundarySegments(bumpContour, []);
                    bumpRegions.push({
                        id: p.x + ", " + p.y + ", " + bumpContour[0].x + ", " + bumpContour[0].y + ", " + bumpContour[0].z,
                        contour: bumpContour,
                        holes: [],
                        height: bumpContour[0].z,
                        bounds: getBounds(bumpContour, bumpContour[0].z),
                        BVH: buildSliceRegionBVH(segments),
                        extruder: 0,
                        shell: false,
                    });
                    return false;
                } else {
                    return true;
                }
            })
        })
    }

    // With bumps, the extra flat layers of a curve augment are printed before them (see below).
    // Asked here: the stack's regions are added to this same list next.
    const flatLayersBeforeBumps = config.curveAugment && bumpRegions.length > 0;
    const sliceRegions: SliceRegion[] = bumpRegions;

    for (let i = 0; i < layerCount; i++) {
        const z = i * config.deltaZ;
        pushAll(sliceRegions, cloudSliceRegions.map(region => {
            // the contour is copied up to this layer's z, so the segments have to be rebuilt
            // from the copies rather than reused from the region they came from
            const contour = region.contour.map(p => new THREE.Vector3(p.x, p.y, z));
            const holes = region.holes.map(hole => hole.map(p => new THREE.Vector3(p.x, p.y, z)));
            const segments = getBoundarySegments(contour, holes);

            return {
                id: region.id + ", " + z,
                contour: contour,
                holes: holes,
                height: z,
                bounds: region.bounds,
                segments: segments,
                BVH: buildSliceRegionBVH(segments),
                extruder: region.extruder,
                shell: false,
            }
        }));
    }

    if (!sliceRegions.length) {
        return null;
    }

    const regionTree = buildRegionTree(sliceRegions, config.deltaZ);

    // Layer 0 is the lowest slice. Every stack starts from the same height, but bumps that were
    // raised above the extra flat layers have no slice right under them, so they are roots of
    // the tree as well, higher up, and must not be taken for where the layers start.
    let modelHeight = Infinity;
    regionTree.forEach(region => {
        if (region.region.height < modelHeight) {
            modelHeight = region.region.height;
        }
    });
    if (!Number.isFinite(modelHeight)) {
        return null;
    }

    const threadDiameters = printer.extruders.map((_, i) => printer.threadDiameter(i));
    const chunkTree = buildChunkForest([{
        roots: regionTree,
        modelObj,
        tipOffset: region => foamClearance(region, modelObj, modelHeight, printer.getVTPSettings(region.extruder), threadDiameters).nozzleHeight,
        thickness: () => config.deltaZ,
        reach: region => foamClearance(region, modelObj, modelHeight, printer.getVTPSettings(region.extruder), threadDiameters).reach,
    }], printer);

    transformedMesh.geometry.computeBoundingBox();
    const bbox = transformedMesh.geometry.boundingBox!;

    // The gradient is stretched over the whole selected area, and the vertical gradient over the
    // whole stack of slices, so every chunk of the model reads the same gradient.
    const gradientMin = new THREE.Vector2(Infinity, Infinity);
    const gradientMax = new THREE.Vector2(-Infinity, -Infinity);
    for (const region of cloudSliceRegions) {
        gradientMin.set(Math.min(gradientMin.x, region.bounds.min.x), Math.min(gradientMin.y, region.bounds.min.y));
        gradientMax.set(Math.max(gradientMax.x, region.bounds.max.x), Math.max(gradientMax.y, region.bounds.max.y));
    }
    let sliceMinZ = Infinity;
    let sliceMaxZ = -Infinity;
    for (const region of sliceRegions) {
        sliceMinZ = Math.min(sliceMinZ, region.height);
        sliceMaxZ = Math.max(sliceMaxZ, region.height);
    }

    const models = new Map<EverydayModel, ModelContext>();
    models.set(modelObj, {
        minZ: bbox.min.z,
        maxZ: bbox.max.z,
        gradientBounds: { min: gradientMin, max: gradientMax },
        verticalGradient: !hasValidGradient && hasGradientVariation
            ? { minZ: sliceMinZ, maxZ: sliceMaxZ }
            : undefined,
        // The stack of layers starts at 0, whatever the height of the object under it.
        spacingRamp: { minZ: 0, maxZ: Math.max(0, layerCount - 1) * config.deltaZ },
    });

    // The head starts out above the origin, clear of the top of the model (and of anything named
    // in minimumSafeZ). Starting the path from up there makes the first approach, to the purge
    // tower or to the first chunk, cross the bed at that height and only then come down, instead
    // of dropping to printing height at the origin and crossing the bed low.
    const safeZ = Math.max(
        bbox.max.z + modelObj.mesh.position.z + TRAVEL_CLEARANCE,
        options.minimumSafeZ ?? -Infinity,
    );
    const startPoint = new THREE.Vector3(0, 0, safeZ);
    // The points are lifted onto the sampled surface in makeChunkPath, layer by layer, after
    // their H* has been resolved.
    const toolpath = makeChunkTreePath(
        chunkTree,
        startPoint,
        new Set<string>(),
        modelHeight,
        {
            threadDiameters: printer.extruders.map((_, i) => printer.threadDiameter(i)),
            shellLayerHeight: printer.shellLayerHeight,
            surface: {
                samplePointMatrix: samplePointMatrixCopy,
                modelMaxZ: bbox.max.z,
            },
            models,
        },
        // A tower placed next to the objects is purged on at tool changes once the whole print
        // is known (see addToolChangePurges); only a tower in the corner is built here.
        printer.purgeTower && !printer.purgeTowerPosition ? makePurgeTowerSpec(printer) : undefined,
        options.purgeTowerStartHeight ?? 0,
        // With bumps, the extra flat layers are printed once the stack is done and before the
        // first bump, which sits on top of them. (Half a layer below the first height above
        // the stack, so rounding cannot put a stack layer on the wrong side.)
        flatLayersBeforeBumps
            ? {
                beforeHeight: (layerCount - 0.5) * config.deltaZ,
                make: printed => makeExtraFlatLayers(printed.filter(tp => tp.role === undefined), layerCount, config.deltaZ),
            }
            : undefined,
    );

    if (!toolpath.length) {
        return null;
    }

    // The purge tower and the travel moves to and from it are in the same toolpath but are not
    // part of the model, and they can be far above it, so the passes below that measure the model
    // leave out everything that carries a role.
    const modelPoints = toolpath.filter(tp => tp.role === undefined);

    // Extra layers on top if needed. With bumps they are already in the path, under the bumps.
    if (config.curveAugment && !flatLayersBeforeBumps) {
        pushAll(toolpath, makeExtraFlatLayers(modelPoints, layerCount, config.deltaZ));
    }

    if (printer.checkCollisions && modelPoints.length) {
        // Only check the first two layers for collisions to reduce time: the head is lowest there.
        // Does two layers to reduce variance when layer sizes aren't equal.
        const checkCount = Math.ceil(modelPoints.length * Math.min(1, 2 / Math.max(1, layerCount)));
        const checkLayer = modelPoints.slice(0, checkCount).map(p => p.point);
        const collision = getRequiredZOffset(
            transformedMesh.geometry,
            modelObj.mesh.position,
            checkLayer,
            printer.extruders[0].nozzleLength,
            printer.printHeadDims,
            COLLISION_OFFSET_TOLERANCE,
        );

        if (collision.requiredOffset > 0) {
            // H = H* d, with d including die swell
            const recommendedHStar = printer.globalVTPSettings.H_star + collision.requiredOffset / printer.threadDiameter(0);
            if (collision.resolved) {
                notify(`Collision detected: the print head would hit "${modelObj.name}". Recommended H* to avoid it: ${recommendedHStar.toFixed(4)}`, 'warning');
            } else {
                notify(`Collision detected: the print head would hit "${modelObj.name}", and raising H* (even to ${recommendedHStar.toFixed(4)}) does not clear it. Choose a different area or orientation.`, 'error');
            }
        }
    }

    // Show how steep the surface is at each sample point, as a single points object.
    const steepnessPositions: number[] = [];
    const steepnessColors: number[] = [];
    const steepnessColor = new THREE.Color();
    for (let i = 0; i < samplePointMatrix.length; i++) {
        const column = samplePointMatrix[i];
        for (let j = 0; j < column.length; j++) {
            const slope = gradientMatrix[i][j];
            if (!slope) {
                continue;
            }
            const point = column[j].point;
            steepnessPositions.push(
                point.x + modelObj.mesh.position.x,
                point.y + modelObj.mesh.position.y,
                point.z + modelObj.mesh.position.z + 0.001,
            );

            const steepness = Math.floor(((Math.atan(Math.sqrt(Math.pow(slope.x, 2) + Math.pow(slope.y, 2)))) / (Math.PI / 2)) * 255) / 255;
            steepnessColor.setHex(Math.floor(0xffffff * steepness));
            steepnessColors.push(steepnessColor.r, steepnessColor.g, steepnessColor.b);
        }
    }
    if (steepnessPositions.length) {
        const geometry = new THREE.BufferGeometry();
        geometry.setAttribute('position', new THREE.Float32BufferAttribute(steepnessPositions, 3));
        geometry.setAttribute('color', new THREE.Float32BufferAttribute(steepnessColors, 3));
        visualizationGroup.add(new THREE.Points(geometry, new THREE.PointsMaterial({ vertexColors: true })));
    }

    // Lead-in: the purge line, then the boundary (with a pause) or a move above the origin, then a
    // move to above where the print starts, all clear of the top of the model.
    const fullToolpath: PathPoint[] = [];
    if (printer.purgeLine) {
        pushAll(fullToolpath, makePurgeLine(printer));
    }
    if (printer.generateBoundary) {
        const boundary = makeBoundaryPath(transformedMesh, modelObj.mesh.position, printer.machine_depth_y, 1, BOUNDARY_OFFSET, true, safeZ);
        tagBoundary(boundary, modelObj);
        pushAll(fullToolpath, boundary);
    } else {
        fullToolpath.push({
            point: new THREE.Vector3(0, 0, safeZ),
            travel: true,
            role: 'approach',
        });
    }
    fullToolpath.push({
        point: new THREE.Vector3(toolpath[0].point.x, toolpath[0].point.y, safeZ),
        travel: true,
        role: 'approach',
    });
    pushAll(fullToolpath, toolpath);

    // --- 4. Visualize the toolpath
    visualizeToolpath(fullToolpath, visualizationGroup, printer.extruders.map(e => e.color), TRAVEL_PREVIEW_COLOR,
        (point, extruder) => printer.moveSpeed(point, extruder));

    visualizer.scene.add(visualizationGroup);
    modelObj.toolpathVisualizationObject = visualizationGroup;

    return fullToolpath;
}
