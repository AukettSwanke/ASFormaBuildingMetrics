// Pure. Copying Forma elements other than buildings (site limits, zones, roads, vegetation, labels…)
// between projects as they are: properties, every representation and the position. Element types are
// not hard-coded: whatever categories the proposal holds are offered. Reading and creating them in
// Forma is in elementCopyForma.ts.

import type { Matrix, Shift } from './transfer';

/** One representation. `json` keeps embedded JSON as is; `blob` holds linked or binary data as base64. */
export interface CopiedRepresentation {
    kind: 'json' | 'blob';
    data: unknown;
    selection?: unknown;
    properties?: Record<string, unknown>;
}

/** An element's own definition. Children refer to other definitions, so an element used many times (a tree) is stored once. */
export interface ElementDef {
    properties: Record<string, unknown>;
    representations: Record<string, CopiedRepresentation>;
    children: { def: string; key?: string; transform?: number[] }[];
}

/** A top-level element of the proposal (a direct child of the root), as placed. */
export interface CopiedElement {
    category: string;
    name?: string;
    /** World transform, column-major 4 × 4. */
    transform: number[];
    def: string;
    /** Content hash (`elementHash`), to tell whether the target already has it. */
    hash: string;
}

/** Categories never offered: buildings go through the building transfer, and every project has its own terrain. */
export const EXCLUDED_CATEGORIES = new Set(['building', 'buildings', 'terrain']);

/** Category for an element with none: its URN system (urn:adsk-forma-elements:<system>:…). */
export const categoryOf = (category: unknown, urn: string): string =>
    typeof category === 'string' && category.trim() ? category.trim() : `system:${urn.split(':')[2] ?? 'unknown'}`;

const NAMES: Record<string, string> = {
    site_limit: 'Site limits', vegetation: 'Vegetation', road: 'Roads', roads: 'Roads', zone: 'Zones', zones: 'Zones',
    label: 'Labels', labels: 'Labels', 'context-envelope': 'Context envelopes',
};

/** A category as a person reads it: "site_limit" → "Site limits", "system:foo" → "Other (foo)". */
export const categoryLabel = (category: string): string => {
    if (NAMES[category]) return NAMES[category];
    if (category.startsWith('system:')) return `Other (${category.slice(7)})`;
    const words = category.replace(/[_-]+/g, ' ').trim();
    return words.charAt(0).toUpperCase() + words.slice(1);
};

// -------------------------------------------------------------
// Base64 (ArrayBuffer ↔ string), without Node's Buffer
// -------------------------------------------------------------
export const toBase64 = (buffer: ArrayBuffer): string => {
    const bytes = new Uint8Array(buffer);
    let s = '';
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(s);
};

export const fromBase64 = (text: string): ArrayBuffer => {
    const s = atob(text);
    const bytes = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) bytes[i] = s.charCodeAt(i);
    return bytes.buffer;
};

// -------------------------------------------------------------
// Content hash: the same definition gives the same hash in any project
// -------------------------------------------------------------
/** JSON with object keys sorted, so key order never changes the hash. */
const canonical = (v: unknown): string => {
    if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
    if (v && typeof v === 'object') {
        return `{${Object.keys(v).sort().filter((k) => (v as any)[k] !== undefined)
            .map((k) => `${JSON.stringify(k)}:${canonical((v as any)[k])}`).join(',')}}`;
    }
    return JSON.stringify(v ?? null);
};

const fnv = (text: string): string => {
    let h1 = 0x811c9dc5, h2 = 0x01000193;
    for (let i = 0; i < text.length; i++) {
        const c = text.charCodeAt(i);
        h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
        h2 = Math.imul(h2 ^ c, 0x5bd1e995) >>> 0;
    }
    return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0');
};

/**
 * Hash of a definition and everything under it. Only the category, representations and children count:
 * Forma may add other properties of its own to an element it creates, and the name may differ.
 */
export const elementHash = (id: string, defs: Record<string, ElementDef>, depth = 0): string => {
    const def = defs[id];
    if (!def || depth > MAX_DEPTH) return 'missing';
    return fnv(canonical({
        category: def.properties.category ?? null,
        representations: def.representations,
        children: def.children.map((c) => ({ hash: elementHash(c.def, defs, depth + 1), key: c.key ?? null, transform: c.transform ?? null })),
    }));
};

/** Deeper hierarchies are refused, which also stops a malformed file that refers to itself. */
export const MAX_DEPTH = 20;

// -------------------------------------------------------------
// Planning an import
// -------------------------------------------------------------
/** Translation of a column-major 4 × 4 transform. */
const origin = (m: number[]) => ({ x: m[12] ?? 0, y: m[13] ?? 0, z: m[14] ?? 0 });

/** An element the target already has: same content and, after the site offset, within this distance (m). */
export const SAME_PLACE = 0.5;

export interface CategoryPlan {
    category: string;
    label: string;
    /** Indexes into the file's elements. */
    toAdd: number[];
    alreadyHere: number;
}

/**
 * Per category, the file's elements to add: those the target lacks. An element counts as present when the
 * target has one of the same category with the same content hash placed at the same spot after the shift.
 * Each target element answers for one file element only.
 */
export const planElementCopy = (
    elements: CopiedElement[], target: { category: string; hash: string; transform: number[] }[], shift: Shift,
): CategoryPlan[] => {
    const used = new Set<number>();
    const plans = new Map<string, CategoryPlan>();
    elements.forEach((e, i) => {
        let plan = plans.get(e.category);
        if (!plan) plans.set(e.category, plan = { category: e.category, label: categoryLabel(e.category), toAdd: [], alreadyHere: 0 });
        const o = origin(e.transform);
        const match = target.findIndex((t, ti) => {
            if (used.has(ti) || t.category !== e.category || t.hash !== e.hash) return false;
            const p = origin(t.transform);
            return Math.hypot(o.x + shift.x - p.x, o.y + shift.y - p.y) <= SAME_PLACE && Math.abs(o.z - p.z) <= SAME_PLACE;
        });
        if (match >= 0) {
            used.add(match);
            plan.alreadyHere++;
        } else plan.toAdd.push(i);
    });
    return [...plans.values()].sort((a, b) => a.label.localeCompare(b.label));
};

/** The transform as a Forma matrix, moved by the site offset. */
export const placeShifted = (transform: number[], shift: Shift): Matrix => {
    const m = [...transform] as Matrix;
    m[12] += shift.x;
    m[13] += shift.y;
    return m;
};

// -------------------------------------------------------------
// Validation of the part of a transfer file this module owns
// -------------------------------------------------------------
const isObj = (v: unknown): v is Record<string, any> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isMatrix = (v: unknown): v is number[] => Array.isArray(v) && v.length === 16 && v.every((x) => typeof x === 'number' && Number.isFinite(x));

/** Keeps definitions and placed elements that are well formed and whose definitions, children included, are present. */
export const parseCopiedElements = (rawDefs: unknown, rawElements: unknown): { defs: Record<string, ElementDef>; elements: CopiedElement[] } => {
    const defs: Record<string, ElementDef> = {};
    if (isObj(rawDefs)) {
        for (const [id, d] of Object.entries(rawDefs)) {
            if (!isObj(d) || !isObj(d.properties) || !isObj(d.representations) || !Array.isArray(d.children)) continue;
            const representations: Record<string, CopiedRepresentation> = {};
            let ok = true;
            for (const [name, r] of Object.entries(d.representations)) {
                if (!isObj(r) || (r.kind !== 'json' && r.kind !== 'blob') || (r.kind === 'blob' && typeof r.data !== 'string')) { ok = false; break; }
                representations[name] = {
                    kind: r.kind, data: r.data,
                    ...(r.selection !== undefined ? { selection: r.selection } : {}),
                    ...(isObj(r.properties) ? { properties: r.properties } : {}),
                };
            }
            const children = d.children.filter((c: any) => isObj(c) && typeof c.def === 'string'
                && (c.key === undefined || typeof c.key === 'string') && (c.transform === undefined || isMatrix(c.transform)));
            if (!ok || children.length !== d.children.length) continue;
            defs[id] = { properties: d.properties, representations, children };
        }
    }
    const complete = (id: string, depth = 0): boolean =>
        depth <= MAX_DEPTH && !!defs[id] && defs[id].children.every((c) => complete(c.def, depth + 1));
    const elements = Array.isArray(rawElements) ? rawElements.filter((e: any): e is CopiedElement =>
        isObj(e) && typeof e.category === 'string' && isMatrix(e.transform) && typeof e.def === 'string' && complete(e.def)
        && (e.name === undefined || typeof e.name === 'string')).map((e: any) => ({ ...e, hash: elementHash(e.def, defs) })) : [];
    return { defs, elements };
};
