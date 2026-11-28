#!/usr/bin/env node
/**
 * Checks that the Hubitat app (apps/homebridge-v2.groovy) and the plugin (src/) agree on
 * which attributes/capabilities are sent and read. Exits 1 on errors; warnings don't fail.
 *
 * Checks:
 *  1. Every attribute a plugin device type reads (relevantAttributes, or devData/deviceData
 *     .attributes.<name>) is in the app's allowedListFLD.attributes (otherwise the app never sends it).
 *     Device types marked `disable: true` in AccessoryManager are skipped.
 *  2. capFilterFLD values (for existing remove* inputs) and remAttrFLD keepIf capabilities are in allowedListFLD.capabilities
 *     (otherwise deviceCapabilityList filters them out and they never match).
 *  3. remAttrFLD keys are real remove* inputs, and its attrs are in allowedListFLD.attributes.
 *  4. For each remAttrFLD row: any plugin device type that reads one of its attributes must either
 *     - guard every devData/deviceData .attributes.<attr> read with a positive hasAttribute("<attr>") or
 *       hasCapability("<removed capability>") in the same class member (a negated call only counts as
 *       an early exit wrapping just that call: if (!x.has...(...)) return/continue/throw); members split
 *       at methods, accessors and fields
 *       (types that only list it in relevantAttributes need such a guard somewhere in the file), or
 *     - be selected by the removed capability (that device type goes away with it), or
 *     - be selected by a capability listed in keepIf (the app keeps sending the attribute).
 *     Otherwise "Remove X" would leave that HomeKit value stale.
 *
 * Parsing is regex-based and tied to the current source layout; it fails loudly if a block isn't found
 * or if any remAttrFLD row doesn't parse.
 */
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const groovy = readFileSync(join(root, "apps/homebridge-v2.groovy"), "utf8");
const devicesDir = join(root, "src/devices");
const accessoryManager = readFileSync(join(root, "src/AccessoryManager.js"), "utf8");

// Plugin attributes the app intentionally doesn't send as attributes, with the reason.
const IGNORED_PLUGIN_ATTRS = {
    status: "device-level field (sItem.status), not an attribute",
    button: "synthesized by the app from pushed/held/doubleTapped events",
    color: "known: Light.js handles it, but HAP has no Characteristic.Color so the app doesn't send it",
};

// App attributes the plugin receives under another name, with the reason.
const APP_ATTRS_MAPPED = {
    pushed: "sent to the plugin as 'button'",
    held: "sent to the plugin as 'button'",
    doubleTapped: "sent to the plugin as 'button'",
    securityKeypad: "sent to the plugin as 'alarmSystemStatus'",
};

const errors = [];
const warnings = [];

function block(src, startRe, name) {
    const m = startRe.exec(src);
    if (!m) throw new Error(`check-app-sync: could not find ${name} in the Groovy app`);
    // walk brackets from the first '[' after the match
    let i = src.indexOf("[", m.index + m[0].length - 1);
    let depth = 0;
    for (let j = i; j < src.length; j++) {
        if (src[j] === "[") depth++;
        else if (src[j] === "]" && --depth === 0) return src.slice(i, j + 1);
    }
    throw new Error(`check-app-sync: unbalanced brackets in ${name}`);
}

const quoted = (s) => [...s.matchAll(/'([^']*)'/g)].map((m) => m[1]);

// ---- Groovy side
const allowedSrc = block(groovy, /allowedListFLD\s*=\s*\[/, "allowedListFLD");
const allowed = {};
for (const key of ["attributes", "capabilities", "commands"]) {
    const sub = block(allowedSrc, new RegExp(`${key}\\s*:\\s*\\[`), `allowedListFLD.${key}`);
    allowed[key] = new Set(quoted(sub));
}

const capFilterSrc = block(groovy, /capFilterFLD\s*=\s*\[/, "capFilterFLD");
const capFilter = Object.fromEntries([...capFilterSrc.matchAll(/'(\w+)'\s*:\s*'([^']*)'/g)].map((m) => [m[1], m[2]]));

const remAttrSrc = block(groovy, /remAttrFLD\s*=\s*\[/, "remAttrFLD");
const remAttr = Object.fromEntries(
    [...remAttrSrc.matchAll(/(\w+)\s*:\s*\[\s*attrs\s*:\s*\[([^\]]*)\]\s*,\s*keepIf\s*:\s*\[([^\]]*)\]\s*\]/g)].map((m) => [m[1], { attrs: quoted(m[2]), keepIf: quoted(m[3]) }]),
);

// Every row key at the start of a line must have parsed; a row in another shape would otherwise be skipped silently.
// keys at line start (any value shape) plus keys after "[" or "," (rows on one line); inner keys excluded
const remAttrKeys = [
    ...new Set(
        [...remAttrSrc.matchAll(/^\s*(\w+)\s*:/gm), ...remAttrSrc.matchAll(/[[,]\s*(\w+)\s*:/g)].map((m) => m[1]).filter((k) => k !== "attrs" && k !== "keepIf"),
    ),
];
const unparsedRows = remAttrKeys.filter((k) => !(k in remAttr));

const removeInputs = new Set([...groovy.matchAll(/^\s*input\s+'(remove\w+)'/gm)].map((m) => m[1]));

const escRe = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Class methods of a device file: [{ start, text }], split at member-level method headers.
function classMethods(src) {
    const ind = /^([ \t]+)static\s+relevantAttributes/m.exec(src)?.[1] ?? "  ";
    // any member-level line at the class-body indent that starts a method, accessor, or field:
    //   name(...) {   async name(   static name(   get name(   set name(   name = (...) => {   name = async (
    // multi-line parameter lists are fine: only the start of the line is matched
    const hdr = new RegExp(`^${ind}(?:static\\s+)?(?:async\\s+|get\\s+|set\\s+)?([#_A-Za-z$][\\w$]*)\\s*(?:\\(|=)`, "gm");
    const starts = [...src.matchAll(hdr)].filter((m) => !["if", "for", "while", "switch", "catch", "function", "return"].includes(m[1])).map((m) => m.index);
    return starts.map((st, i) => ({ start: st, text: src.slice(st, starts[i + 1] ?? src.length) }));
}

// true if text has a positive hasAttribute/hasCapability("name") guard:
//  - a call not negated by "!" (also catches "!(" and "?." forms: the receiver chain may contain "?.")
//  - or a negated call used as an early exit: if (!x.has...("name")) return/continue/throw
function hasPositiveCall(text, fn, name) {
    const call = `[\\w$]+(?:\\??\\.[\\w$]+)*\\??\\.${fn}\\("${escRe(name)}"\\)`;
    for (const m of text.matchAll(new RegExp(`(!\\s*\\(?\\s*)?${call}`, "g"))) {
        if (!m[1]) return true;
        // negated: only an early exit counts, and only when the if ( wraps the negated call by itself
        const before = text.slice(Math.max(0, m.index - 20), m.index);
        const after = text.slice(m.index + m[0].length, m.index + m[0].length + 60);
        if (/if\s*\(\s*$/.test(before) && /^\s*\)*\s*\{?\s*(return|continue|throw)\b/.test(after)) return true;
    }
    return false;
}

// Every .attributes.<attr> read sits in a method with a positive guard; with no such reads, a guard anywhere in the file.
function readsGuarded(src, attr, removedCap) {
    const guardIn = (t) => hasPositiveCall(t, "hasAttribute", attr) || hasPositiveCall(t, "hasCapability", removedCap);
    const reads = [...src.matchAll(new RegExp(`\\.attributes\\.${escRe(attr)}\\b`, "g"))].map((m) => m.index);
    if (!reads.length) return guardIn(src);
    const methods = classMethods(src);
    return reads.every((pos) => {
        const meth = methods.filter((mm) => mm.start <= pos).pop();
        return meth ? guardIn(meth.text) : false;
    });
}

// ---- Plugin side: device types, what they read, how they're selected
const deviceTypes = {}; // ClassName -> { attrs:Set, src, selectors:Set }
for (const file of readdirSync(devicesDir).filter((f) => f.endsWith(".js"))) {
    const src = readFileSync(join(devicesDir, file), "utf8");
    const m = /static\s+relevantAttributes\s*=\s*\[([^\]]*)\]/.exec(src);
    if (!m) continue;
    const attrs = new Set([...m[1].matchAll(/["']([^"']+)["']/g)].map((x) => x[1]));
    for (const r of src.matchAll(/\.attributes\.(\w+)/g)) attrs.add(r[1]);
    deviceTypes[file.replace(/\.js$/, "")] = { attrs, src, selectors: new Set(), disabled: false };
}

// Positive hasCapability() tests in AccessoryManager.initializeDeviceTests(); negated ones are exclusions.
for (const m of accessoryManager.matchAll(/name:\s*"(\w+)",\s*test:\s*\(accessory\)\s*=>([\s\S]*?)\n\s*\},?\s*\n/g)) {
    const cls = m[1][0].toUpperCase() + m[1].slice(1);
    const test = m[2];
    const dt = deviceTypes[cls];
    if (!dt) {
        warnings.push(`AccessoryManager test "${m[1]}" has no matching src/devices/${cls}.js with relevantAttributes`);
        continue;
    }
    if (/^\s*disable:\s*true/m.test(test)) dt.disabled = true;
    for (const c of test.matchAll(/(!?)accessory\.hasCapability\("([^"]+)"\)/g)) if (!c[1]) dt.selectors.add(c[2]);
    for (const c of test.matchAll(/(!?)\[([^\]]*)\]\.some\(\(cap\)\s*=>\s*accessory\.hasCapability\(cap\)\)/g)) {
        if (!c[1]) for (const q of c[2].matchAll(/"([^"]+)"/g)) dt.selectors.add(q[1]);
    }
}

for (const [cls, dt] of Object.entries(deviceTypes)) if (dt.disabled) delete deviceTypes[cls];

// ---- Check 1: plugin reads -> app sends
for (const [cls, dt] of Object.entries(deviceTypes)) {
    for (const a of dt.attrs) {
        if (allowed.attributes.has(a) || a in IGNORED_PLUGIN_ATTRS) continue;
        errors.push(`${cls}.relevantAttributes reads "${a}", but it isn't in allowedListFLD.attributes, so the app never sends it`);
    }
}
const pluginAttrs = new Set(Object.values(deviceTypes).flatMap((dt) => [...dt.attrs]));
for (const a of allowed.attributes) {
    if (!pluginAttrs.has(a) && !(a in APP_ATTRS_MAPPED)) warnings.push(`allowedListFLD.attributes has "${a}", but no plugin device type lists it in relevantAttributes`);
}

// ---- Check 2: capability names the app compares against must survive allowedListFLD.capabilities
for (const [k, cap] of Object.entries(capFilter)) {
    if (!removeInputs.has(`remove${k}`)) continue; // no setting uses this entry
    if (!allowed.capabilities.has(cap)) errors.push(`capFilterFLD['${k}'] = '${cap}' is not in allowedListFLD.capabilities, so remove${k} can never match`);
}

// ---- Check 3 + 4: remAttrFLD
if (!Object.keys(remAttr).length) errors.push("remAttrFLD parsed as empty; check its format");
for (const k of unparsedRows) errors.push(`remAttrFLD row "${k}" didn't parse; expected ${k}: [attrs: [...], keepIf: [...]]`);
for (const [setting, { attrs, keepIf }] of Object.entries(remAttr)) {
    if (!removeInputs.has(setting)) errors.push(`remAttrFLD key "${setting}" has no matching input '${setting}' in the app`);
    for (const c of keepIf) {
        if (!allowed.capabilities.has(c)) errors.push(`remAttrFLD.${setting}.keepIf has "${c}", which isn't in allowedListFLD.capabilities, so it never matches`);
    }
    const removedCap = capFilter[setting.replace(/^remove/, "")];
    if (!removedCap) {
        errors.push(`remAttrFLD key "${setting}" has no capFilterFLD entry, so the capability itself is never removed`);
        continue;
    }
    for (const a of attrs) {
        if (!allowed.attributes.has(a)) errors.push(`remAttrFLD.${setting} attr "${a}" isn't in allowedListFLD.attributes`);
        for (const [cls, dt] of Object.entries(deviceTypes)) {
            if (!dt.attrs.has(a)) continue;
            if (readsGuarded(dt.src, a, removedCap)) continue;
            if (dt.selectors.has(removedCap)) continue;
            if (keepIf.some((c) => dt.selectors.has(c))) continue;
            errors.push(
                `${setting} drops "${a}", but ${cls} reads it without a hasAttribute("${a}")/hasCapability("${removedCap}") guard ` +
                    `and is selected by [${[...dt.selectors].join(", ") || "attributes only"}], none of which is in keepIf [${keepIf.join(", ")}]`,
            );
        }
    }
}

for (const w of warnings) console.warn(`warn:  ${w}`);
for (const e of errors) console.error(`error: ${e}`);
console.log(`check-app-sync: ${errors.length} error(s), ${warnings.length} warning(s)`);
process.exit(errors.length ? 1 : 0);
