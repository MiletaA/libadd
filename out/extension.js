"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.activate = activate;
exports.deactivate = deactivate;
const path = __importStar(require("path"));
const vscode = __importStar(require("vscode"));
const managedKeyPrefix = 'libadd.managedReferencedLibraries:';
function normalizeEntry(entry) {
    return entry.replace(/\\/g, '/');
}
function dedupePreserveOrder(entries) {
    const seen = new Set();
    const out = [];
    for (const e of entries) {
        const n = normalizeEntry(e);
        if (seen.has(n)) {
            continue;
        }
        seen.add(n);
        out.push(n);
    }
    return out;
}
function arraysEqual(a, b) {
    if (a.length !== b.length) {
        return false;
    }
    for (let i = 0; i < a.length; i++) {
        if (a[i] !== b[i]) {
            return false;
        }
    }
    return true;
}
function getFolderKey(folder) {
    return folder.uri.toString();
}
function getManagedKey(folder) {
    return `${managedKeyPrefix}${getFolderKey(folder)}`;
}
function toFolderRelativePath(folder, uri) {
    const rel = path.relative(folder.uri.fsPath, uri.fsPath);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
        return normalizeEntry(uri.fsPath);
    }
    return normalizeEntry(rel);
}
function getLibAddConfig(folder) {
    const cfg = vscode.workspace.getConfiguration('libadd', folder.uri);
    const autoAddEnabled = cfg.get('autoAddEnabled') ?? false;
    const autoAddGlobs = cfg.get('autoAddGlobs') ?? ['**/*.jar'];
    const manualJars = cfg.get('manualJars') ?? [];
    return { autoAddEnabled, autoAddGlobs, manualJars };
}
async function findAutoJarPaths(folder, globs) {
    const found = new Set();
    const exclude = '**/node_modules/**';
    for (const glob of globs) {
        if (!glob || typeof glob !== 'string') {
            continue;
        }
        const uris = await vscode.workspace.findFiles(new vscode.RelativePattern(folder, glob), exclude);
        for (const uri of uris) {
            found.add(toFolderRelativePath(folder, uri));
        }
    }
    return Array.from(found);
}
async function syncFolderLibraries(folder, context, output) {
    const libCfg = getLibAddConfig(folder);
    const autoJarPaths = libCfg.autoAddEnabled ? await findAutoJarPaths(folder, libCfg.autoAddGlobs) : [];
    const desiredManaged = dedupePreserveOrder([
        ...autoJarPaths.map(normalizeEntry),
        ...libCfg.manualJars.map(normalizeEntry),
    ]).sort((a, b) => a.localeCompare(b));
    const javaCfg = vscode.workspace.getConfiguration('java');
    const inspected = javaCfg.inspect('project.referencedLibraries');
    const rawCurrent = inspected?.workspaceValue ?? inspected?.globalValue ?? inspected?.defaultValue;
    let currentKind = 'unknown';
    let includeRaw = [];
    let exclude;
    let sources;
    if (Array.isArray(rawCurrent)) {
        currentKind = 'array';
        includeRaw = rawCurrent.filter((e) => typeof e === 'string');
    }
    else if (rawCurrent && typeof rawCurrent === 'object') {
        currentKind = 'object';
        const obj = rawCurrent;
        if (Array.isArray(obj.include)) {
            includeRaw = obj.include.filter((e) => typeof e === 'string');
        }
        if (Array.isArray(obj.exclude)) {
            exclude = obj.exclude.filter((e) => typeof e === 'string');
        }
        if (obj.sources && typeof obj.sources === 'object' && !Array.isArray(obj.sources)) {
            const filtered = {};
            for (const [k, v] of Object.entries(obj.sources)) {
                if (typeof v === 'string') {
                    filtered[k] = v;
                }
            }
            if (Object.keys(filtered).length > 0) {
                sources = filtered;
            }
        }
    }
    const currentInclude = includeRaw.map(normalizeEntry);
    const prevManaged = (context.workspaceState.get(getManagedKey(folder)) ?? []).map(normalizeEntry);
    const prevSet = new Set(prevManaged);
    const baseInclude = currentInclude.filter((e) => !prevSet.has(normalizeEntry(e)));
    const nextInclude = dedupePreserveOrder([...baseInclude, ...desiredManaged]);
    const includeChanged = !arraysEqual(dedupePreserveOrder(currentInclude), nextInclude);
    const shouldConvertToObject = currentKind !== 'object' && (desiredManaged.length > 0 || prevManaged.length > 0);
    const shouldUpdate = includeChanged || shouldConvertToObject;
    output.appendLine(`[sync] ${folder.name}: autoAdd=${libCfg.autoAddEnabled} autoFound=${autoJarPaths.length} manual=${libCfg.manualJars.length} managed=${desiredManaged.length}`);
    output.appendLine(`[sync] ${folder.name}: referencedLibraries kind=${currentKind} include=${currentInclude.length} exclude=${exclude?.length ?? 0} sources=${sources ? Object.keys(sources).length : 0}`);
    if (shouldUpdate) {
        const nextValue = {
            include: nextInclude,
        };
        if (exclude && exclude.length > 0) {
            nextValue.exclude = exclude;
        }
        if (sources && Object.keys(sources).length > 0) {
            nextValue.sources = sources;
        }
        try {
            await javaCfg.update('project.referencedLibraries', nextValue, vscode.ConfigurationTarget.Workspace);
            output.appendLine(`[sync] ${folder.name}: Updated java.project.referencedLibraries at workspace scope.`);
        }
        catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            output.appendLine(`[sync] ${folder.name}: Workspace update failed (${msg}); trying workspace-folder scope.`);
            const javaCfgFolder = vscode.workspace.getConfiguration('java', folder.uri);
            await javaCfgFolder.update('project.referencedLibraries', nextValue, vscode.ConfigurationTarget.WorkspaceFolder);
        }
        try {
            await vscode.commands.executeCommand('java.projectConfiguration.update');
            output.appendLine(`[sync] ${folder.name}: Triggered java.projectConfiguration.update.`);
        }
        catch {
            output.appendLine(`[sync] ${folder.name}: java.projectConfiguration.update not available.`);
        }
    }
    else {
        output.appendLine(`[sync] ${folder.name}: No changes.`);
    }
    await context.workspaceState.update(getManagedKey(folder), desiredManaged);
}
function getFolderFromUri(uri) {
    if (!uri) {
        return undefined;
    }
    return vscode.workspace.getWorkspaceFolder(uri);
}
async function addJarToManualList(jarUri, folder) {
    const relPath = toFolderRelativePath(folder, jarUri);
    const cfg = vscode.workspace.getConfiguration('libadd', folder.uri);
    const current = (cfg.get('manualJars') ?? []).map(normalizeEntry);
    const next = dedupePreserveOrder([...current, normalizeEntry(relPath)]).sort((a, b) => a.localeCompare(b));
    await cfg.update('manualJars', next, vscode.ConfigurationTarget.WorkspaceFolder);
    return relPath;
}
async function removeJarFromManualList(jarUri, folder) {
    const relPath = normalizeEntry(toFolderRelativePath(folder, jarUri));
    const cfg = vscode.workspace.getConfiguration('libadd', folder.uri);
    const current = (cfg.get('manualJars') ?? []).map(normalizeEntry);
    const next = current.filter((p) => normalizeEntry(p) !== relPath);
    await cfg.update('manualJars', next, vscode.ConfigurationTarget.WorkspaceFolder);
    return relPath;
}
function activate(context) {
    const output = vscode.window.createOutputChannel('LibAdd');
    context.subscriptions.push(output);
    const syncTimers = new Map();
    const runningSync = new Map();
    const resyncRequested = new Set();
    const watchers = new Map();
    const scheduleSync = (folder, delayMs = 300) => {
        const key = getFolderKey(folder);
        const existing = syncTimers.get(key);
        if (existing) {
            clearTimeout(existing);
        }
        const t = setTimeout(() => {
            syncTimers.delete(key);
            void runSync(folder);
        }, delayMs);
        syncTimers.set(key, t);
    };
    const runSync = async (folder) => {
        const key = getFolderKey(folder);
        const existing = runningSync.get(key);
        if (existing) {
            resyncRequested.add(key);
            return existing;
        }
        const p = (async () => {
            await syncFolderLibraries(folder, context, output);
        })()
            .catch((err) => {
            const msg = err instanceof Error ? err.message : String(err);
            output.appendLine(`[sync] Failed for ${folder.name}: ${msg}`);
            void vscode.window.showErrorMessage('LibAdd: Failed to sync libraries. See Output -> LibAdd for details.');
        })
            .finally(() => {
            runningSync.delete(key);
            if (resyncRequested.has(key)) {
                resyncRequested.delete(key);
                scheduleSync(folder, 0);
            }
        });
        runningSync.set(key, p);
        return p;
    };
    const ensureFolderWatcher = (folder) => {
        const key = getFolderKey(folder);
        if (watchers.has(key)) {
            return;
        }
        const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(folder, '**/*.jar'));
        watchers.set(key, watcher);
        const maybeSync = () => {
            const cfg = getLibAddConfig(folder);
            const hadManaged = (context.workspaceState.get(getManagedKey(folder)) ?? []).length > 0;
            if (cfg.autoAddEnabled || cfg.manualJars.length > 0 || hadManaged) {
                scheduleSync(folder);
            }
        };
        watcher.onDidCreate(maybeSync, undefined, context.subscriptions);
        watcher.onDidDelete(maybeSync, undefined, context.subscriptions);
        watcher.onDidChange(maybeSync, undefined, context.subscriptions);
        context.subscriptions.push(watcher);
    };
    const init = () => {
        const folders = vscode.workspace.workspaceFolders ?? [];
        for (const folder of folders) {
            ensureFolderWatcher(folder);
            scheduleSync(folder, 0);
        }
    };
    context.subscriptions.push(vscode.workspace.onDidChangeWorkspaceFolders((e) => {
        for (const removed of e.removed) {
            const key = getFolderKey(removed);
            const w = watchers.get(key);
            if (w) {
                w.dispose();
                watchers.delete(key);
            }
        }
        for (const added of e.added) {
            ensureFolderWatcher(added);
            scheduleSync(added, 0);
        }
    }));
    context.subscriptions.push(vscode.workspace.onDidChangeConfiguration((e) => {
        const folders = vscode.workspace.workspaceFolders ?? [];
        for (const folder of folders) {
            if (e.affectsConfiguration('libadd.autoAddEnabled', folder.uri) ||
                e.affectsConfiguration('libadd.autoAddGlobs', folder.uri) ||
                e.affectsConfiguration('libadd.manualJars', folder.uri)) {
                scheduleSync(folder);
            }
        }
    }));
    context.subscriptions.push(vscode.commands.registerCommand('libadd.syncLibraries', async () => {
        const folders = vscode.workspace.workspaceFolders ?? [];
        for (const folder of folders) {
            await runSync(folder);
        }
    }));
    context.subscriptions.push(vscode.commands.registerCommand('libadd.addJarToLibraries', async (uri) => {
        const folder = getFolderFromUri(uri);
        if (!uri || !folder) {
            void vscode.window.showWarningMessage('LibAdd: Select a JAR inside the workspace.');
            return;
        }
        const addedPath = await addJarToManualList(uri, folder);
        scheduleSync(folder, 0);
        void vscode.window.showInformationMessage(`LibAdd: Added ${addedPath}`);
    }));
    context.subscriptions.push(vscode.commands.registerCommand('libadd.removeJarFromLibraries', async (uri) => {
        const folder = getFolderFromUri(uri);
        if (!uri || !folder) {
            void vscode.window.showWarningMessage('LibAdd: Select a JAR inside the workspace.');
            return;
        }
        const removedPath = await removeJarFromManualList(uri, folder);
        scheduleSync(folder, 0);
        const cfg = getLibAddConfig(folder);
        if (cfg.autoAddEnabled) {
            void vscode.window.showInformationMessage(`LibAdd: Removed ${removedPath} from manual list. Auto-add is enabled, so it may still be included.`);
            return;
        }
        void vscode.window.showInformationMessage(`LibAdd: Removed ${removedPath}`);
    }));
    init();
}
function deactivate() {
    return;
}
//# sourceMappingURL=extension.js.map