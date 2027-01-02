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

class MockPosition {
    constructor(line, character) {
        this.line = line;
        this.character = character;
    }
}

function insertTextAtPosition(existingText, position, insertedText) {
    const lines = existingText.split('\n');
    const targetLine = Math.max(0, Math.min(position.line, lines.length - 1));
    const lineText = lines[targetLine] ?? '';
    const charIndex = Math.max(0, Math.min(position.character, lineText.length));
    lines[targetLine] = lineText.slice(0, charIndex) + insertedText + lineText.slice(charIndex);
    return lines.join('\n');
}

function assertCreateAndInsertEdit(edit, { expectedPath, expectedOverwrite, expectedDisplayName }) {
    assert.equal(edit.operations.length, 2);

    const [createOp, insertOp] = edit.operations;
    assert.equal(createOp.kind, 'createFile');
    assert.equal(createOp.uri.fsPath, expectedPath);
    assert.deepEqual(Object.keys(createOp.options).sort(), ['ignoreIfExists', 'overwrite']);
    assert.equal('contents' in createOp.options, false);
    assert.equal(createOp.options.overwrite, expectedOverwrite);
    assert.equal(createOp.options.ignoreIfExists, false);

    assert.equal(insertOp.kind, 'insert');
    assert.equal(insertOp.uri.fsPath, expectedPath);
    assert.ok(insertOp.position instanceof MockPosition);
    assert.equal(insertOp.position.line, 0);
    assert.equal(insertOp.position.character, 0);
    assert.equal(typeof insertOp.text, 'string');
    assert.match(insertOp.text, /^lixsketch 1\n/);
    if (expectedDisplayName !== undefined) {
        assert.match(insertOp.text, new RegExp(`@name ${JSON.stringify(expectedDisplayName)}\\n`));
    }
    assert.match(insertOp.text, /@viewport 0 0 1920 1080\n$/);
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

    const documents = new Map();
    const events = [];
    const calls = {
        showInputBox: [],
        showOpenDialog: [],
        showWarningMessage: [],
        showErrorMessage: [],
        stat: [],
        writeFile: [],
        applyEdit: [],
        openTextDocument: [],
        save: [],
        executeCommand: [],
    };

    function wrapDocument(docState) {
        return {
            uri: docState.uri,
            fileName: docState.uri.fsPath,
            get isDirty() {
                return docState.isDirty;
            },
            getText() {
                return docState.text;
            },
            async save() {
                calls.save.push(docState.uri);
                events.push(`save:${docState.uri.fsPath}`);
                if (options.onSave) {
                    const customResult = await options.onSave(docState, entries);
                    if (customResult !== undefined) return customResult;
                }
                const diskEntry = entries.get(docState.uri.fsPath);
                if (!diskEntry || diskEntry.type === FileType.Directory) {
                    return false;
                }
                entries.set(docState.uri.fsPath, {
                    type: diskEntry.type,
                    contents: Buffer.from(docState.text, 'utf-8'),
                });
                docState.isDirty = false;
                return true;
            },
        };
    }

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
            if (fileOptions && Object.prototype.hasOwnProperty.call(fileOptions, 'contents')) {
                throw new Error('Unsupported WorkspaceEdit.createFile option: contents');
            }
            this.operations.push({
                kind: 'createFile',
                uri,
                options: {
                    overwrite: fileOptions.overwrite,
                    ignoreIfExists: fileOptions.ignoreIfExists,
                },
            });
        }

        insert(uri, position, text) {
            if (!(position instanceof MockPosition)) {
                throw new Error('WorkspaceEdit.insert requires a vscode.Position');
            }
            if (typeof text !== 'string') {
                throw new Error('WorkspaceEdit.insert requires string text');
            }
            this.operations.push({
                kind: 'insert',
                uri,
                position,
                text,
            });
        }
    }

    const mockVscode = {
        FileType,
        FileSystemError: MockFileSystemError,
        Position: MockPosition,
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

                // Snapshot both disk entries and open document buffers so aborted edits leave state unchanged
                const stagedEntries = new Map();
                for (const [k, v] of entries.entries()) {
                    stagedEntries.set(
                        k,
                        v.type === FileType.Directory
                            ? { type: FileType.Directory }
                            : { type: v.type, contents: Buffer.from(v.contents) }
                    );
                }
                const stagedDocs = new Map();
                for (const [k, doc] of documents.entries()) {
                    stagedDocs.set(k, { uri: doc.uri, text: doc.text, isDirty: doc.isDirty });
                }

                for (const op of edit.operations) {
                    if (op.kind === 'createFile') {
                        const existing = stagedEntries.get(op.uri.fsPath);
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
                        // Resource creation puts an empty 0-byte file on disk
                        stagedEntries.set(op.uri.fsPath, {
                            type: FileType.File,
                            contents: Buffer.alloc(0),
                        });
                        stagedDocs.set(op.uri.fsPath, {
                            uri: op.uri,
                            text: '',
                            isDirty: false,
                        });
                    } else if (op.kind === 'insert') {
                        const diskTarget = stagedEntries.get(op.uri.fsPath);
                        if (!diskTarget || diskTarget.type === FileType.Directory) {
                            return false;
                        }
                        let docState = stagedDocs.get(op.uri.fsPath);
                        if (!docState) {
                            docState = {
                                uri: op.uri,
                                text: diskTarget.contents.toString('utf-8'),
                                isDirty: false,
                            };
                            stagedDocs.set(op.uri.fsPath, docState);
                        }
                        // TextEdit updates only the in-memory TextDocument buffer and marks it dirty
                        docState.text = insertTextAtPosition(docState.text, op.position, op.text);
                        docState.isDirty = true;
                    } else {
                        return false;
                    }
                }

                entries.clear();
                for (const [k, v] of stagedEntries.entries()) {
                    entries.set(k, v);
                }
                documents.clear();
                for (const [k, doc] of stagedDocs.entries()) {
                    documents.set(k, doc);
                }
                return true;
            },
            async openTextDocument(uri) {
                calls.openTextDocument.push(uri);
                events.push(`openTextDocument:${uri.fsPath}`);
                if (options.onOpenTextDocument) {
                    const customDoc = await options.onOpenTextDocument(uri, documents, entries);
                    if (customDoc !== undefined) return customDoc;
                }
                let docState = documents.get(uri.fsPath);
                if (!docState) {
                    const diskEntry = entries.get(uri.fsPath);
                    if (!diskEntry) {
                        throw MockFileSystemError.FileNotFound(uri);
                    }
                    if (diskEntry.type === FileType.Directory) {
                        throw MockFileSystemError.FileIsADirectory(uri);
                    }
                    docState = {
                        uri,
                        text: diskEntry.contents.toString('utf-8'),
                        isDirty: false,
                    };
                    documents.set(uri.fsPath, docState);
                }
                return wrapDocument(docState);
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
        MockWorkspaceEdit,
        MockPosition,
        mockVscode,
        entries,
        documents,
        events,
        calls,
        async runNewDiagram() {
            const handler = commands.get('lixsketch.newDiagram');
            assert.equal(typeof handler, 'function');
            return handler();
        },
    };
}

test('creates a new diagram exclusively when destination does not exist and persists DSL to disk', async () => {
    const harness = createHarness({ inputs: ['architecture'] });
    await harness.runNewDiagram();

    const created = harness.entries.get('/workspace/architecture.lixsketch');
    assert.ok(created, 'expected architecture.lixsketch to be persisted on disk');
    const text = created.contents.toString('utf-8');
    assert.match(text, /^lixsketch 1\n/);
    assert.match(text, /@name "architecture"\n/);
    assert.match(text, /@created "[^"]+"\n/);
    assert.match(text, /@viewport 0 0 1920 1080\n$/);

    assert.equal(harness.calls.writeFile.length, 0);
    assert.equal(harness.calls.applyEdit.length, 1);
    assertCreateAndInsertEdit(harness.calls.applyEdit[0], {
        expectedPath: '/workspace/architecture.lixsketch',
        expectedOverwrite: false,
        expectedDisplayName: 'architecture',
    });
    assert.equal(text, harness.calls.applyEdit[0].operations[1].text);
    assert.equal(harness.calls.openTextDocument.length, 1);
    assert.equal(harness.calls.save.length, 1);
    assert.equal(harness.documents.get('/workspace/architecture.lixsketch').isDirty, false);

    const applyIdx = harness.events.indexOf('applyEdit');
    const saveIdx = harness.events.indexOf('save:/workspace/architecture.lixsketch');
    const openIdx = harness.events.indexOf('executeCommand:vscode.openWith');
    assert.ok(applyIdx !== -1 && applyIdx < saveIdx && saveIdx < openIdx);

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
    assertCreateAndInsertEdit(harness.calls.applyEdit[0], {
        expectedPath: '/workspace/untitled.lixsketch',
        expectedOverwrite: true,
        expectedDisplayName: 'untitled',
    });

    const warnIdx = harness.events.indexOf('showWarningMessage');
    const editIdx = harness.events.indexOf('applyEdit');
    const saveIdx = harness.events.indexOf('save:/workspace/untitled.lixsketch');
    const openIdx = harness.events.indexOf('executeCommand:vscode.openWith');
    assert.ok(warnIdx !== -1 && warnIdx < editIdx && editIdx < saveIdx && saveIdx < openIdx);

    const updated = harness.entries.get('/workspace/untitled.lixsketch').contents.toString('utf-8');
    assert.equal(updated, harness.calls.applyEdit[0].operations[1].text);
    assert.equal(harness.calls.openTextDocument.length, 1);
    assert.equal(harness.calls.save.length, 1);
    assert.equal(harness.documents.get('/workspace/untitled.lixsketch').isDirty, false);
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
    assert.equal(harness.calls.applyEdit.length, 1);
    assertCreateAndInsertEdit(harness.calls.applyEdit[0], {
        expectedPath: '/workspace/diagram-2.lixsketch',
        expectedOverwrite: false,
        expectedDisplayName: 'diagram-2',
    });
    assert.equal(created.contents.toString('utf-8'), harness.calls.applyEdit[0].operations[1].text);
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

        assert.equal(harness.calls.applyEdit.length, 1);
        assertCreateAndInsertEdit(harness.calls.applyEdit[0], {
            expectedPath: '/workspace/race.lixsketch',
            expectedOverwrite: false,
            expectedDisplayName: 'race',
        });
        assert.deepEqual(
            harness.entries.get('/workspace/race.lixsketch').contents,
            concurrentBytes,
            `expected concurrent bytes to survive when applyEdit ${raceMode}`
        );
        assert.equal(harness.documents.has('/workspace/race.lixsketch'), false);
        assert.equal(harness.calls.openTextDocument.length, 0);
        assert.equal(harness.calls.save.length, 0);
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

test('rejects unsupported createFile contents option and relies on insert for initial DSL', async () => {
    const harness = createHarness({ inputs: ['from-insert'] });
    const targetUri = makeUri('/workspace/empty-without-insert.lixsketch');

    // Mock rejects unsupported `contents` option rather than silently accepting it
    const badEdit = new harness.MockWorkspaceEdit();
    assert.throws(
        () =>
            badEdit.createFile(targetUri, {
                overwrite: false,
                ignoreIfExists: false,
                contents: Buffer.from('should-not-be-applied', 'utf-8'),
            }),
        /Unsupported WorkspaceEdit\.createFile option: contents/
    );

    // Without an insert operation, createFile alone produces an empty 0-byte file
    const createOnlyEdit = new harness.MockWorkspaceEdit();
    createOnlyEdit.createFile(targetUri, { overwrite: false, ignoreIfExists: false });
    const applied = await harness.mockVscode.workspace.applyEdit(createOnlyEdit);
    assert.equal(applied, true);
    assert.equal(
        harness.entries.get('/workspace/empty-without-insert.lixsketch').contents.length,
        0
    );

    // Production command populates the new file exclusively through createFile + insert(0, 0)
    await harness.runNewDiagram();
    const edit = harness.calls.applyEdit.at(-1);
    assertCreateAndInsertEdit(edit, {
        expectedPath: '/workspace/from-insert.lixsketch',
        expectedOverwrite: false,
        expectedDisplayName: 'from-insert',
    });
    const createdText = harness.entries.get('/workspace/from-insert.lixsketch').contents.toString('utf-8');
    assert.equal(createdText, edit.operations[1].text);
    assert.equal(harness.documents.get('/workspace/from-insert.lixsketch').isDirty, false);
});

test('insert dirties document buffer without writing to disk until save() is called', async () => {
    const harness = createHarness({ inputs: ['persisted-diagram'] });
    const manualUri = makeUri('/workspace/manual-check.lixsketch');

    // Applying createFile + insert alone leaves disk empty (0 bytes) and marks document dirty
    const edit = new harness.MockWorkspaceEdit();
    edit.createFile(manualUri, { overwrite: false, ignoreIfExists: false });
    edit.insert(manualUri, new harness.MockPosition(0, 0), 'lixsketch 1\n@name "manual"\n');
    const applied = await harness.mockVscode.workspace.applyEdit(edit);

    assert.equal(applied, true);
    assert.equal(harness.entries.get('/workspace/manual-check.lixsketch').contents.length, 0);
    const openDoc = await harness.mockVscode.workspace.openTextDocument(manualUri);
    assert.equal(openDoc.isDirty, true);
    assert.equal(openDoc.getText(), 'lixsketch 1\n@name "manual"\n');
    assert.equal(harness.entries.get('/workspace/manual-check.lixsketch').contents.length, 0);

    // Explicit save flushes buffer to disk and clears dirty state
    assert.equal(await openDoc.save(), true);
    assert.equal(openDoc.isDirty, false);
    assert.equal(
        harness.entries.get('/workspace/manual-check.lixsketch').contents.toString('utf-8'),
        'lixsketch 1\n@name "manual"\n'
    );

    // Production command performs that persistence before opening the custom editor
    await harness.runNewDiagram();
    const persisted = harness.entries.get('/workspace/persisted-diagram.lixsketch').contents.toString('utf-8');
    assert.match(persisted, /^lixsketch 1\n@name "persisted-diagram"\n/);
    assert.equal(harness.documents.get('/workspace/persisted-diagram.lixsketch').isDirty, false);
    assert.equal(harness.calls.executeCommand.length, 1);
});

test('does not redundantly save when document is already clean', async () => {
    const harness = createHarness({
        inputs: ['already-clean'],
        onOpenTextDocument: async (uri, documents, entries) => {
            const docState = documents.get(uri.fsPath);
            // Simulate VS Code auto-save flushing before openTextDocument returns
            entries.set(uri.fsPath, {
                type: FileType.File,
                contents: Buffer.from(docState.text, 'utf-8'),
            });
            docState.isDirty = false;
            return undefined;
        },
    });

    await harness.runNewDiagram();

    assert.equal(harness.calls.openTextDocument.length, 1);
    assert.equal(harness.calls.save.length, 0);
    assert.equal(harness.calls.executeCommand.length, 1);
    assert.match(
        harness.entries.get('/workspace/already-clean.lixsketch').contents.toString('utf-8'),
        /^lixsketch 1\n@name "already-clean"\n/
    );
});

test('handles save returning false, save rejection, and openTextDocument rejection without opening editor', async () => {
    const saveFalseHarness = createHarness({
        inputs: ['save-false'],
        onSave: async () => false,
    });
    await saveFalseHarness.runNewDiagram();
    assert.equal(saveFalseHarness.calls.save.length, 1);
    assert.equal(saveFalseHarness.documents.get('/workspace/save-false.lixsketch').isDirty, true);
    assert.equal(saveFalseHarness.entries.get('/workspace/save-false.lixsketch').contents.length, 0);
    assert.equal(saveFalseHarness.calls.showErrorMessage.length, 1);
    assert.match(saveFalseHarness.calls.showErrorMessage[0].message, /could not save/i);
    assert.equal(saveFalseHarness.calls.executeCommand.length, 0);

    const saveRejectHarness = createHarness({
        inputs: ['save-reject'],
        onSave: async (docState) => {
            throw MockFileSystemError.NoPermissions(docState.uri);
        },
    });
    await saveRejectHarness.runNewDiagram();
    assert.equal(saveRejectHarness.calls.save.length, 1);
    assert.equal(saveRejectHarness.documents.get('/workspace/save-reject.lixsketch').isDirty, true);
    assert.equal(saveRejectHarness.entries.get('/workspace/save-reject.lixsketch').contents.length, 0);
    assert.equal(saveRejectHarness.calls.showErrorMessage.length, 1);
    assert.match(saveRejectHarness.calls.showErrorMessage[0].message, /Permission denied/i);
    assert.equal(saveRejectHarness.calls.executeCommand.length, 0);

    const openDocRejectHarness = createHarness({
        inputs: ['opendoc-reject'],
        onOpenTextDocument: async (uri) => {
            throw MockFileSystemError.Unavailable(uri);
        },
    });
    await openDocRejectHarness.runNewDiagram();
    assert.equal(openDocRejectHarness.calls.save.length, 0);
    assert.equal(openDocRejectHarness.calls.showErrorMessage.length, 1);
    assert.match(openDocRejectHarness.calls.showErrorMessage[0].message, /unavailable/i);
    assert.equal(openDocRejectHarness.calls.executeCommand.length, 0);
});
