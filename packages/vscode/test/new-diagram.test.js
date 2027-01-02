const assert = require('node:assert/strict');
const Module = require('node:module');
const test = require('node:test');

const FileType = {
    Unknown: 0,
    File: 1,
    Directory: 2,
    SymbolicLink: 64,
};

class MockFileSystemError extends Error {
    constructor(code, messageOrUri) {
        const label =
            typeof messageOrUri === 'string'
                ? messageOrUri
                : messageOrUri?.fsPath || messageOrUri?.toString?.() || '';
        super(label ? `${code}: ${label}` : code);
        this.name = `${code} (FileSystemError)`;
        this.code = code;
    }

    static FileNotFound(messageOrUri) {
        return new MockFileSystemError('FileNotFound', messageOrUri);
    }

    static FileExists(messageOrUri) {
        return new MockFileSystemError('FileExists', messageOrUri);
    }

    static FileIsADirectory(messageOrUri) {
        return new MockFileSystemError('FileIsADirectory', messageOrUri);
    }

    static NoPermissions(messageOrUri) {
        return new MockFileSystemError('NoPermissions', messageOrUri);
    }

    static Unavailable(messageOrUri) {
        return new MockFileSystemError('Unavailable', messageOrUri);
    }
}

function makeUri(fsPath) {
    return {
        scheme: 'file',
        fsPath,
        path: fsPath,
        toString: () => `file://${fsPath}`,
    };
}

function createHarness(options = {}) {
    const entries = new Map();
    for (const [entryPath, spec] of Object.entries(options.initialEntries || {})) {
        if (spec.type === FileType.Directory) {
            entries.set(entryPath, { type: FileType.Directory });
        } else {
            const bytes = Buffer.isBuffer(spec.contents)
                ? Buffer.from(spec.contents)
                : Buffer.from(String(spec.contents ?? ''), 'utf-8');
            entries.set(entryPath, { type: spec.type ?? FileType.File, contents: bytes });
        }
    }

    const events = [];
    const calls = {
        showInputBox: [],
        showOpenDialog: [],
        showWarningMessage: [],
        showErrorMessage: [],
        stat: [],
        writeFile: [],
        applyEdit: [],
        executeCommand: [],
    };

    const inputQueue = [...(options.inputs ?? [])];
    const openDialogQueue = [...(options.openDialogs ?? [])];
    const warningQueue = [...(options.warnings ?? [])];
    const errorResponses = [...(options.errorResponses ?? [])];
    const commands = new Map();

    class MockWorkspaceEdit {
        constructor() {
            this.operations = [];
        }

        createFile(uri, fileOptions = {}) {
            this.operations.push({
                kind: 'createFile',
                uri,
                options: {
                    overwrite: fileOptions.overwrite,
                    ignoreIfExists: fileOptions.ignoreIfExists,
                    contents: fileOptions.contents,
                },
            });
        }
    }

    const mockVscode = {
        FileType,
        FileSystemError: MockFileSystemError,
        WorkspaceEdit: MockWorkspaceEdit,
        Uri: {
            file: makeUri,
            joinPath(base, ...segments) {
                const joined = [base.fsPath.replace(/\/+$/, ''), ...segments].join('/');
                return makeUri(joined);
            },
        },
        commands: {
            registerCommand(id, handler) {
                commands.set(id, handler);
                return { dispose() {} };
            },
            async executeCommand(id, ...args) {
                calls.executeCommand.push({ id, args });
                events.push(`executeCommand:${id}`);
                if (options.onExecuteCommand) {
                    return options.onExecuteCommand(id, ...args);
                }
                return undefined;
            },
        },
        window: {
            registerCustomEditorProvider() {
                return { dispose() {} };
            },
            async showInputBox(boxOptions) {
                calls.showInputBox.push(boxOptions);
                events.push('showInputBox');
                if (options.onShowInputBox) {
                    return options.onShowInputBox(boxOptions);
                }
                return inputQueue.length > 0 ? inputQueue.shift() : undefined;
            },
            async showOpenDialog(dialogOptions) {
                calls.showOpenDialog.push(dialogOptions);
                events.push('showOpenDialog');
                return openDialogQueue.length > 0 ? openDialogQueue.shift() : undefined;
            },
            async showWarningMessage(message, ...rest) {
                calls.showWarningMessage.push({ message, rest });
                events.push('showWarningMessage');
                return warningQueue.length > 0 ? warningQueue.shift() : undefined;
            },
            async showErrorMessage(message, ...rest) {
                calls.showErrorMessage.push({ message, rest });
                events.push('showErrorMessage');
                return errorResponses.length > 0 ? errorResponses.shift() : undefined;
            },
        },
        workspace: {
            workspaceFolders:
                options.workspaceFolders === null
                    ? undefined
                    : options.workspaceFolders ?? [{ uri: makeUri('/workspace') }],
            fs: {
                async stat(uri) {
                    calls.stat.push(uri);
                    events.push(`stat:${uri.fsPath}`);
                    if (options.onStat) {
                        const override = await options.onStat(uri, entries);
                        if (override !== undefined) return override;
                    }
                    const entry = entries.get(uri.fsPath);
                    if (!entry) {
                        throw MockFileSystemError.FileNotFound(uri);
                    }
                    return { type: entry.type };
                },
                async writeFile(uri, contents) {
                    calls.writeFile.push({ uri, contents });
                    events.push(`writeFile:${uri.fsPath}`);
                    entries.set(uri.fsPath, {
                        type: FileType.File,
                        contents: Buffer.from(contents),
                    });
                },
            },
            async applyEdit(edit) {
                calls.applyEdit.push(edit);
                events.push('applyEdit');
                if (options.beforeApplyEdit) {
                    await options.beforeApplyEdit(edit, entries);
                }
                if (options.onApplyEdit) {
                    return options.onApplyEdit(edit, entries);
                }
                for (const op of edit.operations) {
                    if (op.kind !== 'createFile') continue;
                    const existing = entries.get(op.uri.fsPath);
                    if (existing) {
                        if (existing.type === FileType.Directory) {
                            return false;
                        }
                        if (op.options.ignoreIfExists) {
                            continue;
                        }
                        if (!op.options.overwrite) {
                            return false;
                        }
                    }
                    const bytes = Buffer.isBuffer(op.options.contents)
                        ? Buffer.from(op.options.contents)
                        : Buffer.from(op.options.contents || '');
                    entries.set(op.uri.fsPath, { type: FileType.File, contents: bytes });
                }
                return true;
            },
        },
    };

    const originalLoad = Module._load;
    const extensionPath = require.resolve('../src/extension');
    const providerPath = require.resolve('../src/EditorProvider');
    delete require.cache[extensionPath];
    delete require.cache[providerPath];

    Module._load = function (request, parent, isMain) {
        if (request === 'vscode') return mockVscode;
        return originalLoad.call(this, request, parent, isMain);
    };

    let extensionModule;
    try {
        extensionModule = require('../src/extension');
    } finally {
        Module._load = originalLoad;
        delete require.cache[extensionPath];
        delete require.cache[providerPath];
    }

    const context = { subscriptions: [] };
    extensionModule.activate(context);

    return {
        extension: extensionModule,
        entries,
        events,
        calls,
        async runNewDiagram() {
            const handler = commands.get('lixsketch.newDiagram');
            assert.equal(typeof handler, 'function');
            return handler();
        },
    };
}

test('creates a new diagram exclusively when destination does not exist', async () => {
    const harness = createHarness({ inputs: ['architecture'] });
    await harness.runNewDiagram();

    const created = harness.entries.get('/workspace/architecture.lixsketch');
    assert.ok(created, 'expected architecture.lixsketch to be created');
    const text = created.contents.toString('utf-8');
    assert.match(text, /^lixsketch 1\n/);
    assert.match(text, /@name "architecture"\n/);
    assert.match(text, /@viewport 0 0 1920 1080\n$/);

    assert.equal(harness.calls.writeFile.length, 0);
    assert.equal(harness.calls.applyEdit.length, 1);
    const op = harness.calls.applyEdit[0].operations[0];
    assert.equal(op.kind, 'createFile');
    assert.equal(op.options.overwrite, false);
    assert.equal(op.options.ignoreIfExists, false);

    assert.equal(harness.calls.executeCommand.length, 1);
    assert.equal(harness.calls.executeCommand[0].id, 'vscode.openWith');
    assert.equal(harness.calls.executeCommand[0].args[0].fsPath, '/workspace/architecture.lixsketch');
    assert.equal(harness.calls.executeCommand[0].args[1], 'lixsketch.editor');
});

test('cancelling overwrite on an existing file leaves bytes intact and does not open editor', async () => {
    const original = Buffer.from('lixsketch 1\n@name "existing"\nrect a at 10, 10 size 20x20\n', 'utf-8');
    const harness = createHarness({
        initialEntries: {
            '/workspace/untitled.lixsketch': { type: FileType.File, contents: original },
        },
        inputs: ['untitled'],
        warnings: [undefined],
    });

    await harness.runNewDiagram();

    const current = harness.entries.get('/workspace/untitled.lixsketch');
    assert.deepEqual(current.contents, original);
    assert.equal(harness.calls.showWarningMessage.length, 1);
    assert.deepEqual(harness.calls.showWarningMessage[0].rest[0], { modal: true });
    assert.equal(harness.calls.applyEdit.length, 0);
    assert.equal(harness.calls.writeFile.length, 0);
    assert.equal(harness.calls.executeCommand.length, 0);
});

test('explicit Overwrite replaces existing file only after modal confirmation and opens editor', async () => {
    const original = Buffer.from('old-content', 'utf-8');
    const harness = createHarness({
        initialEntries: {
            '/workspace/untitled.lixsketch': { type: FileType.File, contents: original },
        },
        inputs: ['untitled'],
        warnings: ['Overwrite'],
    });

    await harness.runNewDiagram();

    assert.equal(harness.calls.showWarningMessage.length, 1);
    assert.equal(harness.calls.applyEdit.length, 1);
    const op = harness.calls.applyEdit[0].operations[0];
    assert.equal(op.options.overwrite, true);

    const warnIdx = harness.events.indexOf('showWarningMessage');
    const editIdx = harness.events.indexOf('applyEdit');
    const openIdx = harness.events.indexOf('executeCommand:vscode.openWith');
    assert.ok(warnIdx !== -1 && warnIdx < editIdx && editIdx < openIdx);

    const updated = harness.entries.get('/workspace/untitled.lixsketch').contents.toString('utf-8');
    assert.match(updated, /^lixsketch 1\n@name "untitled"\n/);
    assert.equal(harness.calls.executeCommand.length, 1);
});

test('choosing another name preserves original file and creates and opens the new file', async () => {
    const original = Buffer.from('preserve-original-diagram', 'utf-8');
    const harness = createHarness({
        initialEntries: {
            '/workspace/untitled.lixsketch': { type: FileType.File, contents: original },
        },
        inputs: ['untitled', 'diagram-2'],
        warnings: ['Choose another name'],
    });

    await harness.runNewDiagram();

    assert.deepEqual(harness.entries.get('/workspace/untitled.lixsketch').contents, original);
    const created = harness.entries.get('/workspace/diagram-2.lixsketch');
    assert.ok(created);
    assert.match(created.contents.toString('utf-8'), /@name "diagram-2"\n/);

    assert.equal(harness.calls.applyEdit.length, 1);
    assert.equal(harness.calls.applyEdit[0].operations[0].options.overwrite, false);
    assert.equal(harness.calls.executeCommand.length, 1);
    assert.equal(harness.calls.executeCommand[0].args[0].fsPath, '/workspace/diagram-2.lixsketch');
});

test('handles already-supplied .lixsketch extension without doubling and protects existing file', async () => {
    const existing = Buffer.from('existing-flow', 'utf-8');
    const harness = createHarness({
        initialEntries: {
            '/workspace/flow.lixsketch': { type: FileType.File, contents: existing },
        },
        inputs: ['flow.lixsketch'],
        warnings: [undefined],
    });

    await harness.runNewDiagram();

    assert.equal(harness.calls.stat[0].fsPath, '/workspace/flow.lixsketch');
    assert.equal(harness.entries.has('/workspace/flow.lixsketch.lixsketch'), false);
    assert.deepEqual(harness.entries.get('/workspace/flow.lixsketch').contents, existing);
    assert.equal(harness.calls.applyEdit.length, 0);
    assert.equal(harness.calls.executeCommand.length, 0);
});

test('directory collision reports error, does not offer overwrite, and does not open directory', async () => {
    const harness = createHarness({
        initialEntries: {
            '/workspace/foo.lixsketch': { type: FileType.Directory },
        },
        inputs: ['foo'],
    });

    await harness.runNewDiagram();

    assert.equal(harness.calls.showErrorMessage.length, 1);
    assert.match(harness.calls.showErrorMessage[0].message, /folder/i);
    assert.equal(harness.calls.showWarningMessage.length, 0);
    assert.equal(harness.calls.applyEdit.length, 0);
    assert.equal(harness.calls.executeCommand.length, 0);
    assert.equal(harness.entries.get('/workspace/foo.lixsketch').type, FileType.Directory);
});

test('concurrent creation race preserves concurrently written content and avoids auto-opening', async () => {
    const concurrentBytes = Buffer.from('concurrently-created-diagram', 'utf-8');

    for (const raceMode of ['returnsFalse', 'throwsFileExists']) {
        const harness = createHarness({
            inputs: ['race'],
            warnings: [undefined],
            beforeApplyEdit(_edit, entries) {
                entries.set('/workspace/race.lixsketch', {
                    type: FileType.File,
                    contents: concurrentBytes,
                });
            },
            onApplyEdit:
                raceMode === 'throwsFileExists'
                    ? (edit) => {
                          throw MockFileSystemError.FileExists(edit.operations[0].uri);
                      }
                    : undefined,
        });

        await harness.runNewDiagram();

        assert.deepEqual(
            harness.entries.get('/workspace/race.lixsketch').contents,
            concurrentBytes,
            `expected concurrent bytes to survive when applyEdit ${raceMode}`
        );
        assert.equal(harness.calls.showWarningMessage.length, 1);
        assert.equal(harness.calls.executeCommand.length, 0);
    }
});

test('filesystem permission or stat error shows error message and does not open editor', async () => {
    const statErrorHarness = createHarness({
        inputs: ['blocked'],
        onStat(uri) {
            throw MockFileSystemError.NoPermissions(uri);
        },
    });
    await statErrorHarness.runNewDiagram();
    assert.equal(statErrorHarness.calls.showErrorMessage.length, 1);
    assert.match(statErrorHarness.calls.showErrorMessage[0].message, /Permission denied/i);
    assert.equal(statErrorHarness.calls.applyEdit.length, 0);
    assert.equal(statErrorHarness.calls.executeCommand.length, 0);

    const rejectedApplyHarness = createHarness({
        inputs: ['readonly'],
        onApplyEdit(edit) {
            throw MockFileSystemError.NoPermissions(edit.operations[0].uri);
        },
    });
    await rejectedApplyHarness.runNewDiagram();
    assert.equal(rejectedApplyHarness.calls.showErrorMessage.length, 1);
    assert.match(rejectedApplyHarness.calls.showErrorMessage[0].message, /Permission denied/i);
    assert.equal(rejectedApplyHarness.calls.executeCommand.length, 0);
});

test('rejects invalid filenames via validateInput and direct input fallback', async () => {
    const invalidInputs = ['', '   ', '.', '..', 'a/b', 'a\\b', '.lixsketch', '  .LIXSKETCH  '];

    for (const badName of invalidInputs) {
        const harness = createHarness({ inputs: [badName] });
        await harness.runNewDiagram();

        const boxOptions = harness.calls.showInputBox[0];
        assert.equal(typeof boxOptions.validateInput, 'function');
        assert.equal(
            typeof boxOptions.validateInput(badName),
            'string',
            `expected validateInput to reject ${JSON.stringify(badName)}`
        );
        assert.equal(harness.calls.showErrorMessage.length, 1);
        assert.equal(harness.calls.stat.length, 0);
        assert.equal(harness.calls.applyEdit.length, 0);
        assert.equal(harness.calls.executeCommand.length, 0);
    }
});

test('normalizes filenames and strips only trailing .lixsketch case-insensitively for @name', async () => {
    const cases = [
        { input: 'diagram', fileName: 'diagram.lixsketch', displayName: 'diagram' },
        { input: 'diagram.lixsketch', fileName: 'diagram.lixsketch', displayName: 'diagram' },
        { input: 'diagram.LIXSKETCH', fileName: 'diagram.lixsketch', displayName: 'diagram' },
        {
            input: 'a.lixsketch.lixsketch',
            fileName: 'a.lixsketch.lixsketch',
            displayName: 'a.lixsketch',
        },
        { input: '  trimmed  ', fileName: 'trimmed.lixsketch', displayName: 'trimmed' },
    ];

    for (const tc of cases) {
        const harness = createHarness({ inputs: [tc.input] });
        await harness.runNewDiagram();

        const expectedPath = `/workspace/${tc.fileName}`;
        const entry = harness.entries.get(expectedPath);
        assert.ok(entry, `expected ${expectedPath} for input ${JSON.stringify(tc.input)}`);
        const text = entry.contents.toString('utf-8');
        assert.match(text, new RegExp(`@name ${JSON.stringify(tc.displayName)}\\n`));
        assert.equal(harness.calls.executeCommand[0].args[0].fsPath, expectedPath);
    }
});

test('cancelling filename prompt performs no filesystem calls and does not open editor', async () => {
    const harness = createHarness({ inputs: [undefined] });
    await harness.runNewDiagram();

    assert.equal(harness.calls.stat.length, 0);
    assert.equal(harness.calls.applyEdit.length, 0);
    assert.equal(harness.calls.writeFile.length, 0);
    assert.equal(harness.calls.executeCommand.length, 0);
    assert.equal(harness.entries.size, 0);
});

test('uses showOpenDialog when no workspace is open and protects existing files there', async () => {
    const pickedDir = makeUri('/picked-folder');

    const createHarnessOk = createHarness({
        workspaceFolders: null,
        openDialogs: [[pickedDir]],
        inputs: ['standalone'],
    });
    await createHarnessOk.runNewDiagram();
    assert.ok(createHarnessOk.entries.has('/picked-folder/standalone.lixsketch'));
    assert.equal(createHarnessOk.calls.executeCommand.length, 1);

    const existing = Buffer.from('keep-picked-diagram', 'utf-8');
    const overwriteProtected = createHarness({
        workspaceFolders: null,
        openDialogs: [[pickedDir]],
        initialEntries: {
            '/picked-folder/standalone.lixsketch': { type: FileType.File, contents: existing },
        },
        inputs: ['standalone'],
        warnings: [undefined],
    });
    await overwriteProtected.runNewDiagram();
    assert.deepEqual(overwriteProtected.entries.get('/picked-folder/standalone.lixsketch').contents, existing);
    assert.equal(overwriteProtected.calls.applyEdit.length, 0);
    assert.equal(overwriteProtected.calls.executeCommand.length, 0);

    const cancelledFolder = createHarness({
        workspaceFolders: null,
        openDialogs: [undefined],
        inputs: ['should-not-run'],
    });
    await cancelledFolder.runNewDiagram();
    assert.equal(cancelledFolder.calls.showInputBox.length, 0);
    assert.equal(cancelledFolder.calls.applyEdit.length, 0);
    assert.equal(cancelledFolder.calls.executeCommand.length, 0);
});

test('treats applyEdit returning false as failure and does not open editor', async () => {
    const harness = createHarness({
        inputs: ['failed-apply'],
        onApplyEdit: async () => false,
    });

    await harness.runNewDiagram();

    assert.equal(harness.calls.applyEdit.length, 1);
    assert.equal(harness.calls.showErrorMessage.length, 1);
    assert.match(harness.calls.showErrorMessage[0].message, /Could not create "failed-apply\.lixsketch"/);
    assert.equal(harness.calls.executeCommand.length, 0);
    assert.equal(harness.entries.has('/workspace/failed-apply.lixsketch'), false);
});

test('handles editor opening failure gracefully after file creation without overwriting again', async () => {
    const harness = createHarness({
        inputs: ['open-fails'],
        onExecuteCommand: async () => {
            throw new Error('Custom editor unavailable');
        },
    });

    await harness.runNewDiagram();

    const created = harness.entries.get('/workspace/open-fails.lixsketch');
    assert.ok(created, 'file should remain created');
    assert.equal(harness.calls.applyEdit.length, 1);
    assert.equal(harness.calls.executeCommand.length, 1);
    assert.equal(harness.calls.showErrorMessage.length, 1);
    assert.match(harness.calls.showErrorMessage[0].message, /Created "open-fails\.lixsketch".*Custom editor unavailable/);
    assert.doesNotMatch(harness.calls.showErrorMessage[0].message, /Could not create/);
});
