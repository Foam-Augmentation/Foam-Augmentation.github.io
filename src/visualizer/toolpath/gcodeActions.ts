import type Visualizer from '../Visualizer';
import type { PathPoint } from './pathTypes';
import { notify, withBusy } from '../gui/notify';
import * as THREE from 'three';
import type { EverydayModel } from '../types/modelTypes';
import {
    generateAugmentFoamToolpath,
    generateFoamToolpath,
    getTransformedMesh,
    makePurgeLine,
    visualizeToolpath,
} from './generateFoamToolpath';
import { getPrusaSlicerBridge, sliceRegularParts, type RegularSlicerUsed } from './prusaSlicer';
import { PrusaConnection } from './prusaConnection';
import { DEFAULT_FOAM_SHELL_CONFIG, validateFoamShellConfig } from './foamShells';
import type { SupportIsland } from './foamSupports';
import type { ShellSlice } from '../utils/shellRegions';
import { resampleSelection } from './sampleSelectedMesh';
import { disposeObject3D } from '../gui/modelActions';
import { plateFingerprint, summarizePlate } from './plateSlice';
import { buildPrintGcodeWithEstimate, combineToolpaths, getPurgeTowerHeight } from './buildGcode';
import { describeEstimate } from '../gui/objectSummary';
import { describeHeadConflicts, placePurgeTower } from '../gui/placement';
import { describeHeadCollisions, findHeadCollisions, type HeadCollisionReport } from './printCollision';
import { saveGcodeToFile } from './saveGcodeToFile';
import { defaultDownloadName } from '../gui/downloadName';
import { TRAVEL_CLEARANCE, TRAVEL_PREVIEW_COLOR } from './toolpathConstants';


/**
 * Handler for "Save Toolpath G-Code": builds one G-code file from every everyday model that has
 * a selection, and downloads it.
 *
 * The toolpaths are generated here, at save time, one model after the other, so that
 * - they reflect the parameters as they are now, not as they were when the area was selected,
 * - the shared purge tower continues from one model into the next, and
 * - the G-code bodies are emitted in a single pass, with the tool that is picked carried from
 *   each model into the next (see {@link buildPrintGcode}).
 *
 * Problems are reported to the user as toasts; the returned promise never rejects.
 *
 * @param {Visualizer} visualizer The visualizer holding the models and the printer.
 * @returns {Promise<void>} Resolves once the file has been handed to the browser (or nothing was saved).
 */
export function saveAugmentGcode(visualizer: Visualizer): Promise<void> {
    const models = visualizer.everydayModelList.filter(
        model => model.kind === 'augment' && model.toolpathSamplePoints && model.toolpathSamplePoints.length > 0
    );
    if (!models.length) {
        notify('There is no augmentation to export yet. Press “Select Foam Area” on an Augmentation object and drag over it first.', 'warning');
        return Promise.resolve();
    }

    return withBusy('Generating G-code…', () => {
        placeTowerOrWarn(visualizer);
        const toolpaths: PathPoint[][] = [];
        let purgeTowerHeight = 0;
        // The highest point of everything printed so far, which later models have to stay clear of.
        let highestZ = -Infinity;
        for (const model of models) {
            // The sample points carry the object's rotation, scale and grid size as they were
            // when the area was last sampled. An edit made a moment ago is only sampled by a
            // refresh that waits for typing to stop, so the area is sampled again here rather
            // than trusting that the refresh has run.
            if (model.selectedRegularFoamMesh) {
                resampleSelection(visualizer, model);
            }
            const toolpath = generateAugmentFoamToolpath(visualizer, model, {
                purgeTowerStartHeight: purgeTowerHeight,
                minimumSafeZ: highestZ + TRAVEL_CLEARANCE,
            });
            if (!toolpath) {
                notify(`"${model.name}" has no printable area and was left out of the G-code.`, 'warning');
                continue;
            }
            purgeTowerHeight = Math.max(purgeTowerHeight, getPurgeTowerHeight(toolpath));
            for (const point of toolpath) {
                if (point.point.z > highestZ) {
                    highestZ = point.point.z;
                }
            }
            toolpaths.push(toolpath);
        }
        // Every preview was just drawn again from the current settings: a refresh still waiting
        // has nothing left to do, and the preview bar must let go of the previews it replaced.
        visualizer.markToolpathsFresh(models);
        visualizer.updateActionStates();

        if (!toolpaths.length) {
            notify('No G-code was saved: none of the selections has a printable area.', 'warning');
            return;
        }

        const { gcode, estimate } = buildPrintGcodeWithEstimate(visualizer.printer, toolpaths);
        saveGcodeToFile(gcode, defaultDownloadName(models.length === 1 ? models[0].name : 'toolpath', 'gcode'));
        notify(`G-code for ${toolpaths.length} model${toolpaths.length === 1 ? '' : 's'} saved. ${describeEstimate(estimate)}.`, 'success');
        warnAboutHeadConflicts(visualizer, models);
    }).catch(error => {
        // withBusy has already shown the message; keep the details for debugging.
        console.error(error);
    });
}

/** At most this many head conflicts are spelled out; the rest are counted. */
const MAX_REPORTED_CONFLICTS = 3;

/**
 * Warns when printing foam at one of the objects in a file would bring the print head into
 * another one of them that is taller than the nozzle (see utils/arrange.ts). Arrange keeps such
 * objects apart; this catches objects the user placed by hand.
 *
 * @param {Visualizer} visualizer The visualizer, for the printer.
 * @param {EverydayModel[]} models The objects the file prints at.
 */
function warnAboutHeadConflicts(visualizer: Visualizer, models: EverydayModel[]): void {
    const conflicts = describeHeadConflicts(visualizer, models);
    if (!conflicts.length) return;
    const more = conflicts.length - MAX_REPORTED_CONFLICTS;
    notify(
        `${conflicts.slice(0, MAX_REPORTED_CONFLICTS).join(' ')}${more > 0 ? ` (and ${more} more)` : ''} Move them apart, or press Arrange.`,
        'warning'
    );
}

/**
 * Checks a sliced plate for the print head running into what the same file prints before it
 * (see printCollision.ts): a foam print started beside a finished regular part, a chunk of foam
 * printed beside one that already stands taller, a move that crosses a part too low.
 *
 * @param {Visualizer} visualizer The visualizer, for the printer's head and nozzles.
 * @param {PathPoint[]} toolpath The whole plate in print order, moves between objects included.
 * @returns {HeadCollisionReport} What the head would hit. Empty if it stays clear.
 */
export function checkPlateForHeadCollisions(visualizer: Visualizer, toolpath: PathPoint[]): HeadCollisionReport {
    const printer = visualizer.printer;
    return findHeadCollisions(toolpath, {
        box: printer.printHeadDims,
        nozzleLengths: printer.extruders.map(extruder => extruder.nozzleLength),
        threadDiameters: printer.extruders.map((_, i) => printer.threadDiameter(i)),
    });
}

/**
 * Slices the regular-print objects into one toolpath.
 *
 * In the desktop app with PrusaSlicer installed, PrusaSlicer slices them; otherwise the built-in
 * slicer does (all of them together, layer by layer). Anything the user should know about which
 * slicer ran is shown as a toast.
 *
 * @param {Visualizer} visualizer The visualizer holding the printer and the scene.
 * @param {EverydayModel[]} models The objects whose kind is `regular`.
 * @returns {Promise<{ toolpath: PathPoint[], slicer: RegularSlicerUsed }>} The toolpath (empty if
 *          there is nothing to print) and which slicer made it.
 * @throws {Error} If an object's regular-print settings are invalid, or PrusaSlicer fails.
 */
async function sliceRegularModels(
    visualizer: Visualizer,
    models: EverydayModel[],
): Promise<{ toolpath: PathPoint[], slicer: RegularSlicerUsed }> {
    // Whatever was previewed for these objects before is about to be out of date.
    models.forEach(model => {
        disposeObject3D(model.toolpathVisualizationObject);
        model.toolpathVisualizationObject = undefined;
    });
    if (!models.length) {
        return { toolpath: [], slicer: 'builtin' };
    }

    const { toolpath, slicer, notes } = await sliceRegularParts(
        visualizer.printer,
        models.map(model => ({
            // Rotation and scale are baked into the copy; the position is added as an offset.
            mesh: getTransformedMesh(model.mesh),
            offset: model.mesh.position.clone(),
            config: model.regularConfig,
            name: model.name,
            objectId: model.objectId,
        }))
    );
    notes.forEach(note => notify(note, 'warning'));
    return { toolpath, slicer };
}

/**
 * Puts the purge tower next to the objects (see placePurgeTower), and says so when there is no
 * room for it there and it goes in the far corner of the bed instead.
 *
 * @param {Visualizer} visualizer The visualizer holding the models and the printer.
 */
function placeTowerOrWarn(visualizer: Visualizer): void {
    if (!placePurgeTower(visualizer) && visualizer.printer.purgeTower) {
        notify('There is no room for the purge tower next to the objects, clear of the print head, so it is in the far corner of the bed if one is printed. Check that the head clears it.', 'warning');
    }
}

/** What PrusaSlicer worked out for the Foam Prints on the plate, by object id. */
interface FoamPrusaParts {
    shells?: Map<number, ShellSlice>;
    supports?: Map<number, SupportIsland[]>;
}

/**
 * Has PrusaSlicer work out the shells (walls, bottom layers and top layers) of the Foam Prints, and the
 * supports of those that ask for them (see PrusaConnection). In a plain browser, or without
 * PrusaSlicer, the objects get the built-in walls only, with a warning when that leaves out
 * something they ask for.
 *
 * @param {Visualizer} visualizer The visualizer holding the printer.
 * @param {EverydayModel[]} models The objects whose kind is `foam`.
 * @returns {Promise<FoamPrusaParts>} What PrusaSlicer worked out. Empty without PrusaSlicer.
 * @throws {Error} If a shell or support setting is invalid, or PrusaSlicer fails.
 */
async function sliceFoamModelsWithPrusa(visualizer: Visualizer, models: EverydayModel[]): Promise<FoamPrusaParts> {
    if (!models.length) return {};
    const shellConfigOf = (model: EverydayModel) => model.shellConfig ?? DEFAULT_FOAM_SHELL_CONFIG;
    const supported = models.filter(model => model.supportConfig && model.supportConfig.supports !== 'none');
    models.forEach(model => validateFoamShellConfig(visualizer.printer, shellConfigOf(model), model.name));

    const prusa = await PrusaConnection.open(visualizer.printer);
    if (!prusa) {
        const warnWithout = (without: string, left: EverydayModel[]) => {
            if (!left.length) return;
            notify(`Only the desktop app with PrusaSlicer installed can make ${without}, so ${left.map(model => `“${model.name}”`).join(', ')} ${left.length === 1 ? 'is' : 'are'} printed without them.`, 'warning');
        };
        warnWithout('supports', supported);
        // Bottom layers are on by default, so without the desktop app they go unmentioned here: the
        // Shell folder says so.
        warnWithout('top layers', models.filter(model => shellConfigOf(model).topLayers));
        if (getPrusaSlicerBridge()) {
            notify('PrusaSlicer was not found, so the walls of the Foam Prints are the built-in ones, without bottom or top layers. Choose it under Slicer → Locate PrusaSlicer….', 'warning');
        }
        return {};
    }

    const fromPrusa = await prusa.foamPrints(models.map(model => ({
        // Rotation and scale are baked into the copy; the position is added as an offset.
        mesh: getTransformedMesh(model.mesh),
        offset: model.mesh.position.clone(),
        name: model.name,
        objectId: model.objectId,
        shellConfig: shellConfigOf(model),
        supportConfig: model.supportConfig,
    })));
    prusa.notes.forEach(note => notify(note, 'warning'));
    return fromPrusa;
}

/**
 * Replaces the travel a toolpath opens with by an approach from above.
 *
 * The foam slicer starts its path at the bed origin and travels to the model at printing
 * height. On an empty bed that is harmless, but once other parts have been printed the nozzle
 * would be dragged through whatever stands in between. This drops those opening travel moves
 * and instead arrives straight above the point where printing starts, at `safeZ`, then goes
 * down to it.
 *
 * @param {PathPoint[]} toolpath The toolpath. It is not modified.
 * @param {number} safeZ A height (mm) that clears everything printed so far.
 * @returns {PathPoint[]} The toolpath with its opening travel replaced. A toolpath that never
 *                        extrudes, or does not open with a travel, is returned unchanged.
 */
export function leadInFromAbove(toolpath: PathPoint[], safeZ: number): PathPoint[] {
    const firstPrint = toolpath.findIndex(point => !point.travel);
    if (firstPrint <= 0) {
        return toolpath;
    }

    // The last opening travel point is where printing starts from; keep it as the landing point.
    const landing = toolpath[firstPrint - 1];
    // The dropped points may be the ones that say which tool to use: carry that over.
    const extruder = toolpath.slice(0, firstPrint).find(point => point.extruder !== undefined)?.extruder;
    const above: PathPoint = {
        point: new THREE.Vector3(landing.point.x, landing.point.y, Math.max(safeZ, landing.point.z)),
        travel: true,
        role: 'approach',
    };
    if (extruder !== undefined) {
        above.extruder = extruder;
    }
    return [above, landing, ...toolpath.slice(firstPrint)];
}

/**
 * Returns the highest point of a toolpath.
 *
 * @param {PathPoint[]} toolpath The toolpath.
 * @returns {number} The largest z, or -Infinity for an empty toolpath.
 */
function highestZ(toolpath: PathPoint[]): number {
    let highest = -Infinity;
    for (const point of toolpath) {
        if (point.point.z > highest) highest = point.point.z;
    }
    return highest;
}

/**
 * Handler for "Slice Prints": slices every Foam Print and Regular Print object on the plate into
 * one G-code file, shows its toolpath and keeps the file for "Export Print G-Code" (see
 * {@link exportPlateGcode}), so the result can be looked at before it is saved. The work runs
 * behind a busy overlay because slicing blocks the page.
 *
 * Regular prints come first, all of them together layer by layer; the foam prints follow.
 * Foam prints get their walls, bottom and top layers and supports from PrusaSlicer first (see
 * sliceFoamModelsWithPrusa).
 * Between the two the head rises clear of everything printed so far and crosses to the first
 * foam point at that height. Augmentation objects are not part of this file (see
 * {@link saveAugmentGcode}).
 *
 * With "Check Collisions" on, the sliced toolpath is then checked for the print head running into
 * parts printed earlier in the file (see {@link checkPlateForHeadCollisions}). What it finds is
 * shown as a toast and kept in the slice's summary; the file can still be exported.
 *
 * Problems are reported to the user as toasts; the returned promise never rejects.
 *
 * @param {Visualizer} visualizer The visualizer holding the models and the printer.
 * @returns {Promise<void>} Resolves once the plate is sliced (or nothing was).
 */
export function slicePlate(visualizer: Visualizer): Promise<void> {
    const foamModels = visualizer.everydayModelList.filter(model => model.kind === 'foam');
    const regularModels = visualizer.everydayModelList.filter(model => model.kind === 'regular');
    const models = [...regularModels, ...foamModels];
    if (!models.length) {
        notify('There is nothing to slice. Add a Foam Print or Regular Print object first.', 'warning');
        return Promise.resolve();
    }

    // Taken before slicing, so an export can tell whether the plate changed since.
    const fingerprint = plateFingerprint(visualizer.config, visualizer.everydayModelList);

    return withBusy('Slicing plate…', async () => {
        const printer = visualizer.printer;
        // The old slice's preview goes now, so it is never shown next to the new one.
        visualizer.invalidatePlateSlice();
        placeTowerOrWarn(visualizer);

        const regular = await sliceRegularModels(visualizer, regularModels);
        const regularPath = regular.toolpath;
        // The purge line is printed once, at the very start of the file. The foam slicer adds
        // its own when it is the only thing printed; with regular prints first, it goes in front
        // of those instead.
        // The whole plate is drawn below, in print order; the foam slicer need not draw its part.
        // The foam's moves across the bed must clear the finished regular parts.
        const regularSafeZ = highestZ(regularPath) + TRAVEL_CLEARANCE;
        const fromPrusa = await sliceFoamModelsWithPrusa(visualizer, foamModels);
        const foamPath = foamModels.length
            ? generateFoamToolpath(visualizer, foamModels, { preview: false, ...fromPrusa, ...(regularPath.length ? { purgeLine: false, minimumSafeZ: regularSafeZ } : {}) })
            : [];

        const toolpaths: PathPoint[][] = [];
        if (regularPath.length) {
            toolpaths.push(printer.purgeLine ? [...makePurgeLine(printer), ...regularPath] : regularPath);
        }
        if (foamPath.length) {
            if (regularPath.length) {
                // Leave the finished regular parts straight up, then cross to the foam print
                // above everything that has been printed.
                const safeZ = highestZ(regularPath) + TRAVEL_CLEARANCE;
                const last = regularPath[regularPath.length - 1].point;
                toolpaths[0].push({ point: new THREE.Vector3(last.x, last.y, safeZ), travel: true, role: 'approach' });
                toolpaths.push(leadInFromAbove(foamPath, safeZ));
            } else {
                toolpaths.push(foamPath);
            }
        }

        if (!toolpaths.length) {
            notify('Slicing produced nothing to print. Check that the objects are on the bed and have some height.', 'warning');
            return;
        }

        const { gcode, estimate } = buildPrintGcodeWithEstimate(printer, toolpaths);
        // The whole file in the order it prints, moves between objects included.
        const plateToolpath = combineToolpaths(toolpaths, printer);
        // With "Check Collisions" on, the finished toolpath is checked against what it has
        // printed by then. Without it, only the objects' outlines are compared (see below).
        const headCollisions = printer.checkCollisions ? checkPlateForHeadCollisions(visualizer, plateToolpath) : undefined;
        const summary = summarizePlate(toolpaths.flat(), gcode, {
            regularSlicer: regularModels.length ? regular.slicer : undefined,
            estimate,
            filamentDiameter: printer.diameter_filament,
            densities: printer.extruders.map(extruder => extruder.filamentDensity),
            headCollisions,
        });

        // One preview of the whole file.
        const preview = new THREE.Group();
        visualizeToolpath(plateToolpath, preview, printer.extruders.map(e => e.color), TRAVEL_PREVIEW_COLOR,
            (point, extruder) => printer.moveSpeed(point, extruder));
        visualizer.scene.add(preview);
        const previews = [preview];

        visualizer.setPlateSlice({
            gcode,
            fileName: defaultDownloadName(models.length === 1 ? models[0].name : 'toolpath', 'gcode'),
            summary,
            fingerprint,
            previews,
            stale: false,
        });

        notify('Plate sliced. Check the preview and the summary, then press Export Print G-Code.', 'success');
        if (headCollisions) {
            // The toolpath itself was checked, which says more than the outlines can: it knows
            // what is printed by the time the head gets somewhere.
            const message = describeHeadCollisions(
                headCollisions,
                id => visualizer.everydayModelList.find(model => model.objectId === id)?.name ?? 'object',
            );
            if (message) notify(message, 'error');
        } else {
            warnAboutHeadConflicts(visualizer, models);
        }
    }).catch(error => {
        // withBusy has already shown the message; keep the details for debugging.
        console.error(error);
    });
}

/**
 * Handler for "Export Print G-Code": saves the G-code of the last plate slice.
 *
 * Refuses, with a message, when there is no slice or the plate has changed since it was made:
 * the file would no longer print what is on the plate.
 *
 * @param {Visualizer} visualizer The visualizer holding the plate slice.
 */
export function exportPlateGcode(visualizer: Visualizer): void {
    const slice = visualizer.plateSlice;
    if (!slice) {
        notify('Slice the plate first: press Slice Prints.', 'warning');
        return;
    }
    // Every change the app knows of marks the slice stale; the fingerprint also catches the rest.
    if (slice.stale || plateFingerprint(visualizer.config, visualizer.everydayModelList) !== slice.fingerprint) {
        visualizer.invalidatePlateSlice();
        notify('The plate changed after it was sliced, so this G-code no longer matches it. Press Slice Prints again.', 'warning');
        return;
    }
    saveGcodeToFile(slice.gcode, slice.fileName);
    notify('Print G-code saved.', 'success');
}
