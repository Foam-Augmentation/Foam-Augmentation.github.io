// src/visualizer/gui/placement.ts
/**
 * Placing objects on the bed: resting them on it, laying them on a face, arranging the plate,
 * finding free space for new objects and copies, and checking that printing foam will not drive
 * the print head into another part. The geometry is in utils/arrange.ts; this file turns meshes
 * into outlines and applies the results.
 */
import * as THREE from 'three';
import type Visualizer from '../Visualizer';
import type Printer from '../../printer/Printer';
import type { EverydayModel, ObjectKind } from '../types/modelTypes';
import { syncAuxTransforms, syncTransformFields } from './modelActions';
import {
    arrange,
    circlePolygon,
    convexHull,
    findFreeSpot,
    headConflicts,
    type ArrangeItem,
    type ArrangeSpace,
    type Point2,
} from '../utils/arrange';
import { BOUNDARY_OFFSET, PURGE_LINE_COUNT, PURGE_LINE_SEPARATION } from '../toolpath/toolpathConstants';
import { notify } from './notify';

/** The smallest gap (mm) between two objects when arranging, as in PrusaSlicer. */
const ARRANGE_SPACING = 6;
/** The grid (mm) positions are tried on. */
const ARRANGE_STEP = 2.5;

/**
 * The bed and printer as the arranger needs them: size, margin, spacing, the print head's reach,
 * and the area the purge line takes. The purge tower takes no fixed area: slicing puts it next to
 * the objects, wherever they are (see placePurgeTower).
 *
 * @param printer - The printer.
 * @returns The arranging space.
 */
export function arrangeSpace(printer: Printer): ArrangeSpace {
    const reserved = [];
    if (printer.purgeLine) {
        // The purge line runs along the front edge, PURGE_LINE_COUNT passes deep.
        const depth = printer.bedMargin + PURGE_LINE_SEPARATION * (PURGE_LINE_COUNT - 1);
        reserved.push([{ x: 0, y: 0 }, { x: printer.machine_depth, y: 0 }, { x: printer.machine_depth, y: depth }, { x: 0, y: depth }]);
    }
    const head = printer.printHeadDims;
    // With Print Boundary on, the nozzle also goes round each foam print and augmentation
    // BOUNDARY_OFFSET outside its outline, so the head body reaches that much further.
    const boundary = printer.generateBoundary ? BOUNDARY_OFFSET : 0;
    return {
        width: printer.machine_depth,
        depth: printer.machine_depth_y,
        margin: printer.bedMargin,
        spacing: ARRANGE_SPACING,
        head: { minX: head.min.x - boundary, minY: head.min.y - boundary, maxX: head.max.x + boundary, maxY: head.max.y + boundary },
        // The shortest nozzle decides how close the head body comes to a part.
        nozzleLength: Math.min(...printer.extruders.map(e => e.nozzleLength)),
        reserved,
        step: ARRANGE_STEP,
    };
}

/**
 * A mesh as the arranger sees it: its outline seen from above (relative to its position) and its height.
 *
 * @param mesh - The mesh, placed.
 * @returns The outline and the height of its top.
 */
function meshFootprint(mesh: THREE.Mesh): { outline: Point2[], top: number } {
    mesh.updateMatrixWorld(true);
    // The outline only depends on the geometry and how it is turned and scaled, and the top on
    // its height above the bed as well. Kept per geometry, so placing one object does not go
    // through every vertex of every other object again.
    const key = [...mesh.quaternion.toArray(), ...mesh.scale.toArray(), mesh.position.z].join(',');
    const cached = footprints.get(mesh.geometry);
    if (cached && cached.key === key) {
        return cached.footprint;
    }
    const footprint = computeFootprint(mesh);
    footprints.set(mesh.geometry, { key, footprint });
    return footprint;
}

/** The footprint last worked out for each geometry, and the orientation it was worked out for. */
const footprints = new WeakMap<THREE.BufferGeometry, { key: string, footprint: { outline: Point2[], top: number } }>();

function computeFootprint(mesh: THREE.Mesh): { outline: Point2[], top: number } {
    const position = mesh.geometry.getAttribute('position') as THREE.BufferAttribute;
    const vertex = new THREE.Vector3();
    const points: Point2[] = [];
    let top = -Infinity;
    for (let i = 0; i < position.count; i++) {
        vertex.fromBufferAttribute(position, i).applyMatrix4(mesh.matrixWorld);
        points.push({ x: vertex.x - mesh.position.x, y: vertex.y - mesh.position.y });
        if (vertex.z > top) top = vertex.z;
    }
    return { outline: convexHull(points), top: Number.isFinite(top) ? top : 0 };
}

/**
 * An object as the arranger sees it.
 *
 * @param model - The object.
 * @returns Its outline, position, height, whether foam is printed at it and whether it may move.
 */
export function arrangeItem(model: EverydayModel): ArrangeItem {
    return itemOf(model.mesh, model.kind, model.objectId);
}

function itemOf(mesh: THREE.Mesh, kind: ObjectKind, id: number): ArrangeItem {
    const { outline, top } = meshFootprint(mesh);
    return {
        id,
        outline,
        position: { x: mesh.position.x, y: mesh.position.y },
        top,
        foam: kind !== 'regular',
        // An augmentation is a real object on the bed: it stays where it was put.
        movable: kind !== 'augment',
    };
}

/** The id the purge tower goes by among the objects when it is placed. No object has it. */
const PURGE_TOWER_ID = -2;

/**
 * Where the purge tower goes: the free spot nearest the middle of the objects on the plate. The
 * tower is placed like a Foam Print that is as tall as the printer: clear of the purge line, the
 * spacing away from every object, outside the print head's reach around every object while it is
 * printed (the tower stands as tall as what is printed so far), and with every object taller
 * than the nozzle outside the head's reach around the tower while the tower is printed (a regular
 * part is finished before the tower starts, and an Augmentation is a real object on the bed).
 *
 * @param printer - The printer.
 * @param models - The objects on the plate.
 * @returns The center of the tower, or null if there are no objects or there is no room.
 */
export function purgeTowerSpot(printer: Printer, models: EverydayModel[]): Point2 | null {
    const items = models.map(arrangeItem);
    if (!items.length) return null;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const item of items) {
        for (const p of item.outline) {
            minX = Math.min(minX, p.x + item.position.x); maxX = Math.max(maxX, p.x + item.position.x);
            minY = Math.min(minY, p.y + item.position.y); maxY = Math.max(maxY, p.y + item.position.y);
        }
    }
    const tower: ArrangeItem = {
        id: PURGE_TOWER_ID,
        outline: circlePolygon({ x: 0, y: 0 }, printer.purgeTowerRadius),
        position: { x: 0, y: 0 },
        top: printer.machine_height,
        foam: true,
        movable: true,
    };
    return findFreeSpot(tower, items, arrangeSpace(printer), { x: (minX + maxX) / 2, y: (minY + maxY) / 2 });
}

/**
 * Puts the purge tower next to the objects on the plate (see purgeTowerSpot), for the toolpaths
 * worked out next. Where there is no room for it, it goes back to the far corner of the bed.
 *
 * @param visualizer - The Visualizer instance.
 * @returns False if there was no room next to the objects (the tower is then in the corner).
 */
export function placePurgeTower(visualizer: Visualizer): boolean {
    const spot = purgeTowerSpot(visualizer.printer, visualizer.everydayModelList);
    visualizer.printer.purgeTowerPosition = spot ? new THREE.Vector2(spot.x, spot.y) : undefined;
    return spot !== null || !visualizer.everydayModelList.length;
}

/**
 * Moves a mesh up or down so its lowest point rests on the bed, whatever its rotation and scale.
 *
 * @param mesh - The mesh.
 */
export function dropMeshToBed(mesh: THREE.Mesh): void {
    mesh.updateMatrixWorld(true);
    // Precise: from the vertices. The default turns the mesh's own bounding box with it, whose
    // corners sit lower than the mesh at any angle that is not a multiple of 90°.
    const box = new THREE.Box3().setFromObject(mesh, true);
    if (!box.isEmpty()) mesh.position.z -= box.min.z;
}

/**
 * Brings everything that hangs off an object's placement up to date after its mesh moved: the
 * auxiliary meshes, the numbers in its Transform folder, and its toolpath (an augmentation's is
 * generated again; a print's plate slice goes out of date).
 *
 * @param visualizer - The Visualizer instance.
 * @param model - The object that moved.
 */
export function placementChanged(visualizer: Visualizer, model: EverydayModel): void {
    syncAuxTransforms(model);
    syncTransformFields(model);
    visualizer.scheduleToolpathRefresh(model);
}

/**
 * Turns an object so the face with the given normal faces down, and rests it on the bed.
 *
 * @param visualizer - The Visualizer instance.
 * @param model - The object.
 * @param worldNormal - The face's outward normal, in world coordinates.
 */
export function layOnFace(visualizer: Visualizer, model: EverydayModel, worldNormal: THREE.Vector3): void {
    const turn = new THREE.Quaternion().setFromUnitVectors(worldNormal.clone().normalize(), new THREE.Vector3(0, 0, -1));
    model.mesh.quaternion.premultiply(turn);
    dropMeshToBed(model.mesh);
    placementChanged(visualizer, model);
}

/**
 * Finds the free spot nearest to `near` for a mesh about to join the plate, clear of every object
 * on it, and moves the mesh there. Leaves it where it is if it fits nowhere.
 *
 * @param visualizer - The Visualizer instance.
 * @param mesh - The new mesh, rotated and scaled as it will be.
 * @param kind - What it will be.
 * @param near - Where to look first. Defaults to where the mesh is.
 * @returns True if it was placed clear of everything.
 */
export function placeNewMesh(visualizer: Visualizer, mesh: THREE.Mesh, kind: ObjectKind, near?: Point2): boolean {
    const item = itemOf(mesh, kind, -1);
    const others = visualizer.everydayModelList.filter(model => model.mesh !== mesh).map(arrangeItem);
    const spot = findFreeSpot(item, others, arrangeSpace(visualizer.printer), near ?? item.position);
    if (!spot) return false;
    mesh.position.x = spot.x;
    mesh.position.y = spot.y;
    return true;
}

/**
 * Arranges the plate: every Foam Print and Regular Print moves to where it is clear of the others,
 * of the Augmentation objects (which stay put) and of the purge line, packed around the
 * middle of the bed. A foam print is kept clear of the print head's reach around it.
 *
 * @param visualizer - The Visualizer instance.
 */
export function arrangePlate(visualizer: Visualizer): void {
    const models = visualizer.everydayModelList;
    if (!models.some(model => model.kind !== 'augment')) {
        notify('There is nothing to arrange: Augmentation objects stay where they are.', 'info');
        return;
    }
    const { positions, unplaced } = arrange(models.map(arrangeItem), arrangeSpace(visualizer.printer));
    for (const model of models) {
        const at = positions.get(model.objectId);
        if (!at) continue;
        model.mesh.position.x = at.x;
        model.mesh.position.y = at.y;
        placementChanged(visualizer, model);
    }
    if (unplaced.length) {
        const names = models.filter(model => unplaced.includes(model.objectId)).map(model => `“${model.name}”`);
        notify(`${names.join(', ')} did not fit on the bed with the room the print head needs, and stayed where ${unplaced.length === 1 ? 'it was' : 'they were'}.`, 'warning');
    } else {
        notify('Plate arranged.', 'success');
    }
}

/**
 * Describes every place where printing foam at one object would bring the print head into another
 * object that is taller than the nozzle.
 *
 * @param visualizer - The Visualizer instance.
 * @param models - The objects on the plate to check.
 * @returns One sentence per conflict. Empty if there is none.
 */
export function describeHeadConflicts(visualizer: Visualizer, models: EverydayModel[]): string[] {
    const name = (id: number) => `“${models.find(model => model.objectId === id)?.name ?? 'object'}”`;
    return headConflicts(models.map(arrangeItem), arrangeSpace(visualizer.printer))
        .map(([foam, other]) => `While foam prints at ${name(foam)}, the print head would reach ${name(other)}.`);
}
