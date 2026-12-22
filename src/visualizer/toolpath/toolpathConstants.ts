/**
 * Numbers the toolpath generators share. Anything that depends on the machine (bed size, nozzle,
 * purge tower position) lives on the Printer instead; these are the remaining fixed choices.
 */

/** Maximum distance (mm) between consecutive toolpath points after filling. Smaller follows curves and gradients more closely. */
export const TOOLPATH_FILL_DISTANCE = 0.5;

/** Slack (mm) when turning a height into a layer index, so a layer sitting exactly on a boundary lands in it. */
export const LAYER_INDEX_TOLERANCE = 1e-4;

/** How far (mm) above the tallest thing printed so far the head lifts before a long travel move. */
export const TRAVEL_CLEARANCE = 10;

/** Height (mm) the purge line is printed at. */
export const PURGE_LINE_Z = 0.3;
/** Distance (mm) between the passes of the purge line. */
export const PURGE_LINE_SEPARATION = 2;
/** Number of passes the purge line makes across the bed. */
export const PURGE_LINE_COUNT = 2;
/** How far (mm) the head lifts off the purge line before travelling to the print. */
export const PURGE_LINE_LIFT = 2;

/** Height (mm) of the first layer of the boundary outline. */
export const BOUNDARY_FIRST_LAYER_Z = 0.1;
/** Height (mm) of each further boundary layer. */
export const BOUNDARY_LAYER_HEIGHT = 0.2;
/** How far (mm) outside the model's base the boundary outline is printed. */
export const BOUNDARY_OFFSET = 1;

/** Distance (mm) between ironing passes over a shell region. */
export const IRONING_LINE_SPACING = 0.4;

/** Number of beads making up the purge tower's wall. */
export const PURGE_TOWER_WALL_LINES = 3;
/** Rough length (mm) of each straight chord of the purge tower's spiral. */
export const PURGE_TOWER_POINT_SPACING = 0.5;
/**
 * How much filament (mm) a tool pushes out on the purge tower right after it is picked, to clear
 * what oozed and cooled in the nozzle while it was parked. Rounded up to whole tower layers.
 */
export const PURGE_TOWER_PURGE_LENGTH = 15;
/** How far (mm) the nozzle wipes back over the purge it just laid, after retracting, so a string breaks on the tower. */
export const PURGE_TOWER_WIPE_LENGTH = 10;
/** Speed (mm/min) of the wipe over the purge tower. */
export const PURGE_TOWER_WIPE_SPEED = 3000;
/** Speed (mm/min) of the retraction after a purge and of pushing the filament back out: slow enough for TPU. */
export const PURGE_RETRACT_SPEED = 1200;
/**
 * Speed (mm/min) of the moves of a tool change: to and from the dock, the tower and the print.
 * Fast, so a hot tool has little time to ooze. The firmware holds a vertical move to the Z axis's
 * own limit.
 */
export const TOOLCHANGE_CROSSING_SPEED = 9000;

/** Flat layers added on top of a curve-augmented stack. */
export const CURVE_AUGMENT_EXTRA_FLAT_LAYERS = 3;

/** Alpha-shape radius (mm) used to turn sampled points into printable regions. */
export const POINT_CLOUD_ALPHA = 5;

/** Accuracy (mm) of the extra clearance the collision check recommends. */
export const COLLISION_OFFSET_TOLERANCE = 0.02;

/** Tolerance (mm) for the bed-bounds check, so points that sit exactly on an edge pass. */
export const BOUNDS_TOLERANCE = 1e-6;

/** Preview colour of travel moves: muted, so the printed lines stand out against the dark scene. */
export const TRAVEL_PREVIEW_COLOR = 0x7f8fa6;

/**
 * G-code commands an outside slicer (PrusaSlicer) changes how the printer moves and extrudes with:
 * acceleration (M204), jerk (M205) and pressure advance (M572 on the XL, M900 on the MK3S). The
 * reader keeps them, and the emitter switches between the slicer's values and the app's own.
 */
export const MOTION_COMMANDS: ReadonlySet<string> = new Set(['M204', 'M205', 'M572', 'M900']);

/** The PrusaSlicer printer profile the app's printer starts as: an XL with 0.4 mm nozzles. */
export const DEFAULT_PRUSA_PRINTER_PROFILE = 'Original Prusa XL Input Shaper 0.4 nozzle';
