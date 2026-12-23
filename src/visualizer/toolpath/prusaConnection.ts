import type * as THREE from 'three';
import type Printer from '../../printer/Printer';
import type { PathPoint } from './pathTypes';
import { formatPrusaIni, parsePrusaGcode, type PrusaConfig } from './prusaGcode';
import { getPrusaSlicerBridge, isPrusaSlicerAvailable, loadVendorBundle, partToStl, type PrusaSlicerBridge } from './prusaSlicer';
import { profileIni } from './prusaProfiles';
import { shellSettings, sliceFoamShells, validateFoamShellConfig, type FoamShellConfig, type FoamShellPart } from './foamShells';
import { buildSupportPrusaConfig, sliceFoamSupports, validateFoamSupportConfig, type FoamSupportConfig, type FoamSupportPart, type SupportIsland } from './foamSupports';
import type { ShellSlice } from '../utils/shellRegions';

/** A Foam Print to have PrusaSlicer work something out for. */
export interface FoamPart {
    /** The mesh with its rotation and scale baked in (see getTransformedMesh). */
    mesh: THREE.Mesh;
    /** Where it sits on the bed. */
    offset: THREE.Vector3;
    name: string;
    objectId: number;
}

/** A Foam Print with everything PrusaSlicer is to work out for it. */
export interface FoamPrintPart extends FoamPart {
    shellConfig: FoamShellConfig;
    /** Leave out for no supports. */
    supportConfig?: FoamSupportConfig;
}

/** Heights and diameters (mm) closer than this are the same. */
const SAME_SIZE = 1e-4;

/**
 * Whether PrusaSlicer can work out a Foam Print's shell and supports in one go: both on, in
 * layers of the same height, from nozzles of the same size, and with the object on the bed (its
 * shell is always sliced as if it stood there).
 *
 * @param {Printer} printer The printer.
 * @param {FoamPrintPart} part The Foam Print.
 * @returns {boolean} Whether one run does for both.
 */
export function canShareRun(printer: Printer, part: FoamPrintPart): boolean {
    const { shellConfig, supportConfig } = part;
    if (!supportConfig || supportConfig.supports === 'none') return false;
    const same = (a: number, b: number) => Math.abs(a - b) < SAME_SIZE;
    part.mesh.geometry.computeBoundingBox();
    return same(shellConfig.layerHeight, supportConfig.supportLayerHeight)
        && same(printer.extruders[0].nozzleDiameter, printer.extruders[supportConfig.supportExtruder].nozzleDiameter)
        && same(part.offset.z + part.mesh.geometry.boundingBox!.min.z, 0);
}

/**
 * The settings to slice a Foam Print with for both its shell and its supports: those for the
 * supports, printing a shell instead of the cheapest object that needs them.
 *
 * @param {Printer} printer The printer.
 * @param {FoamShellConfig} shell The shell settings.
 * @param {FoamSupportConfig} supports The support settings.
 * @returns {PrusaConfig} The settings.
 */
export function buildSharedPrusaConfig(printer: Printer, shell: FoamShellConfig, supports: FoamSupportConfig): PrusaConfig {
    return { ...buildSupportPrusaConfig(printer, supports), ...shellSettings(printer, shell) };
}

/**
 * Everything the foam slicer asks of PrusaSlicer goes through here: the shells and the supports of
 * Foam Prints. It runs PrusaSlicer on one object at a time and hands back what it printed;
 * foamShells.ts and foamSupports.ts say what to slice with and what to keep of the result.
 * (Regular Prints are sliced whole by PrusaSlicer, see prusaSlicer.ts.)
 */
export class PrusaConnection {
    /** Anything the user should know about what PrusaSlicer did. */
    readonly notes: string[] = [];
    private vendorIni?: Promise<string>;

    /**
     * @param {Printer} printer The printer.
     * @param {PrusaSlicerBridge} bridge The desktop app's bridge.
     */
    constructor(readonly printer: Printer, private readonly bridge: PrusaSlicerBridge) {}

    /**
     * Connects to PrusaSlicer, if there is one.
     *
     * @param {Printer} printer The printer.
     * @returns {Promise<PrusaConnection | undefined>} Undefined in a plain browser, or when PrusaSlicer is missing.
     */
    static async open(printer: Printer): Promise<PrusaConnection | undefined> {
        const bridge = getPrusaSlicerBridge();
        return bridge && await isPrusaSlicerAvailable(bridge) ? new PrusaConnection(printer, bridge) : undefined;
    }

    /**
     * Slices one object, with the printer profile chosen in the app (for retraction and the like)
     * under the given settings.
     *
     * @param {FoamPart} part The object.
     * @param {PrusaConfig} config The settings.
     * @param {number} extruder The extruder it is sliced for.
     * @returns {Promise<PathPoint[]>} What PrusaSlicer printed. Empty if nothing.
     * @throws {Error} If PrusaSlicer fails.
     */
    async slice(part: FoamPart, config: PrusaConfig, extruder: number): Promise<PathPoint[]> {
        this.vendorIni ??= loadVendorBundle(this.bridge)
            .then(bundle => bundle ? profileIni(bundle, { printer: this.printer.prusaPrinterProfile }) : '');
        const vendorIni = await this.vendorIni;
        const { gcode } = await this.bridge.slice({
            parts: [{ name: part.name, stl: partToStl(part) }],
            ini: formatPrusaIni(config),
            ...(vendorIni ? { profileIni: vendorIni } : {}),
        });
        return parsePrusaGcode(gcode, { extruder });
    }

    /**
     * Works out the shells of Foam Prints and the supports of those that ask for them. PrusaSlicer
     * runs once for an object whose shell and supports have the same layer height, and otherwise
     * once for each (see canShareRun).
     *
     * @param {FoamPrintPart[]} parts The Foam Prints.
     * @returns {Promise<{ shells: Map<number, ShellSlice>, supports: Map<number, SupportIsland[]> }>} Both, by object id.
     * @throws {Error} If a setting is invalid, or PrusaSlicer fails.
     */
    async foamPrints(parts: FoamPrintPart[]): Promise<{ shells: Map<number, ShellSlice>; supports: Map<number, SupportIsland[]> }> {
        const supported = parts.filter(part => part.supportConfig && part.supportConfig.supports !== 'none');
        // All of them first, so a wrong setting is reported before anything is sliced.
        parts.forEach(part => validateFoamShellConfig(this.printer, part.shellConfig, part.name));
        supported.forEach(part => validateFoamSupportConfig(this.printer, part.supportConfig!, part.name));

        const shared = new Map<number, PathPoint[]>();
        for (const part of supported) {
            if (!canShareRun(this.printer, part)) continue;
            const config = buildSharedPrusaConfig(this.printer, part.shellConfig, part.supportConfig!);
            shared.set(part.objectId, await this.slice(part, config, part.supportConfig!.supportExtruder));
        }
        return {
            shells: await this.shells(parts.map(part => ({ ...part, config: part.shellConfig })), shared),
            supports: await this.supports(supported.map(part => ({ ...part, config: part.supportConfig! })), shared),
        };
    }

    /** The walls, bottom layers and top layers of Foam Prints, by object id (see sliceFoamShells). */
    shells(parts: FoamShellPart[], shared?: ReadonlyMap<number, PathPoint[]>): Promise<Map<number, ShellSlice>> {
        return sliceFoamShells(this, parts, shared);
    }

    /** The supports of the Foam Prints that ask for them, by object id (see sliceFoamSupports). */
    supports(parts: FoamSupportPart[], shared?: ReadonlyMap<number, PathPoint[]>): Promise<Map<number, SupportIsland[]>> {
        return sliceFoamSupports(this, parts, shared);
    }
}
