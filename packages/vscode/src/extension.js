const vscode = require('vscode');
const { LixSketchEditorProvider } = require('./EditorProvider');

const LIXSKETCH_EXT_RE = /\.lixsketch$/i;

function validateDiagramName(rawName) {
    if (typeof rawName !== 'string') {
        return 'Diagram name cannot be empty.';
    }
    const trimmed = rawName.trim();
    if (!trimmed) {
        return 'Diagram name cannot be empty.';
    }
    if (trimmed.includes('/') || trimmed.includes('\\')) {
        return 'Diagram name cannot contain path separators (/ or \\).';
    }
    if (trimmed === '.' || trimmed === '..') {
        return 'Diagram name cannot be "." or "..".';
    }
    const displayName = trimmed.replace(LIXSKETCH_EXT_RE, '');
    if (!displayName || displayName === '.' || displayName === '..') {
        return 'Please enter a valid diagram name before .lixsketch.';
    }
    return undefined;
}

function normalizeDiagramName(rawName) {
    const validationError = validateDiagramName(rawName);
    if (validationError) {
        throw new Error(validationError);
    }
    const trimmed = rawName.trim();
    const displayName = trimmed.replace(LIXSKETCH_EXT_RE, '');
    return {
        displayName,
        fileName: `${displayName}.lixsketch`,
    };
}

function isFileNotFoundError(err) {
    return err?.code === 'FileNotFound';
}

function isFileExistsError(err) {
    return err?.code === 'FileExists';
}

function formatFileSystemError(err, action) {
    const code = err?.code;
    if (code === 'NoPermissions') {
        return `Permission denied while ${action}.`;
    }
    if (code === 'Unavailable') {
        return `The filesystem is unavailable while ${action}.`;
    }
    if (code === 'FileIsADirectory') {
        return `A folder already exists at the destination.`;
    }
    if (code === 'FileNotADirectory') {
        return `The destination parent path is not a folder.`;
    }
    if (code === 'FileExists') {
        return `The destination file already exists.`;
    }
    if (code === 'Readonly' || /read-?only/i.test(err?.message || '')) {
        return `Cannot write to a read-only filesystem while ${action}.`;
    }
    return `Failed while ${action}${err?.message ? `: ${err.message}` : '.'}`;
}

async function resolveDestinationConflict(statResult, fileName, messagePrefix) {
    if (typeof statResult?.type === 'number' && (statResult.type & vscode.FileType.Directory) !== 0) {
        const action = await vscode.window.showErrorMessage(
            `Cannot create "${fileName}" because a folder with that name already exists.`,
            'Choose another name'
        );
        return action === 'Choose another name' ? 'rename' : 'cancel';
    }

    const choice = await vscode.window.showWarningMessage(
        `${messagePrefix} "${fileName}" already exists. Do you want to overwrite it?`,
        { modal: true },
        'Overwrite',
        'Choose another name'
    );
    if (choice === 'Overwrite') return 'overwrite';
    if (choice === 'Choose another name') return 'rename';
    return 'cancel';
}

async function createNewDiagram() {
    const workspaceFolders = vscode.workspace.workspaceFolders;
    let targetDir;

    if (workspaceFolders && workspaceFolders.length > 0) {
        targetDir = workspaceFolders[0].uri;
    } else {
        const selected = await vscode.window.showOpenDialog({
            canSelectFiles: false,
            canSelectFolders: true,
            canSelectMany: false,
            openLabel: 'Select folder',
        });
        if (!selected || selected.length === 0) return;
        targetDir = selected[0];
    }

    let currentInput = 'untitled';

    while (true) {
        const rawName = await vscode.window.showInputBox({
            prompt: 'Diagram name',
            value: currentInput,
            validateInput: validateDiagramName,
        });
        if (rawName === undefined) return;

        const validationError = validateDiagramName(rawName);
        if (validationError) {
            await vscode.window.showErrorMessage(validationError);
            return;
        }

        const { displayName, fileName } = normalizeDiagramName(rawName);
        currentInput = displayName;

        let fileUri;
        try {
            fileUri = vscode.Uri.joinPath(targetDir, fileName);
        } catch (err) {
            await vscode.window.showErrorMessage(formatFileSystemError(err, `resolving "${fileName}"`));
            return;
        }

        let allowOverwrite = false;

        try {
            const stat = await vscode.workspace.fs.stat(fileUri);
            const resolution = await resolveDestinationConflict(stat, fileName, 'A diagram named');
            if (resolution === 'rename') continue;
            if (resolution === 'cancel') return;
            allowOverwrite = true;
        } catch (err) {
            if (!isFileNotFoundError(err)) {
                await vscode.window.showErrorMessage(formatFileSystemError(err, `checking "${fileName}"`));
                return;
            }
        }

        // Write an empty `.lixsketch` document (text DSL, see
        // src/content/docs/lixsketch-dsl.md). Older JSON .lixsketch files still open.
        const emptyScene = [
            'lixsketch 1',
            `@name ${JSON.stringify(displayName)}`,
            `@created ${JSON.stringify(new Date().toISOString())}`,
            '@viewport 0 0 1920 1080',
            '',
        ].join('\n');

        let created = false;
        let retryWithNewName = false;

        while (!created) {
            const edit = new vscode.WorkspaceEdit();
            edit.createFile(fileUri, {
                overwrite: allowOverwrite,
                ignoreIfExists: false,
            });
            edit.insert(fileUri, new vscode.Position(0, 0), emptyScene);

            let applied = false;
            let applyErr = null;
            try {
                applied = await vscode.workspace.applyEdit(edit);
            } catch (err) {
                applyErr = err;
            }

            if (applied) {
                created = true;
                break;
            }

            if (!allowOverwrite && (!applyErr || isFileExistsError(applyErr))) {
                let concurrentStat = null;
                let statErr = null;
                try {
                    concurrentStat = await vscode.workspace.fs.stat(fileUri);
                } catch (err) {
                    statErr = err;
                }

                if (concurrentStat) {
                    const resolution = await resolveDestinationConflict(
                        concurrentStat,
                        fileName,
                        'Another file named'
                    );
                    if (resolution === 'rename') {
                        retryWithNewName = true;
                        break;
                    }
                    if (resolution === 'overwrite') {
                        allowOverwrite = true;
                        continue;
                    }
                    return;
                }

                if (statErr && !isFileNotFoundError(statErr)) {
                    await vscode.window.showErrorMessage(formatFileSystemError(statErr, `checking "${fileName}"`));
                    return;
                }
            }

            await vscode.window.showErrorMessage(
                applyErr
                    ? formatFileSystemError(applyErr, `creating "${fileName}"`)
                    : `Could not create "${fileName}".`
            );
            return;
        }

        if (retryWithNewName) continue;

        try {
            const document = await vscode.workspace.openTextDocument(fileUri);
            if (document.isDirty) {
                const saved = await document.save();
                if (!saved) {
                    await vscode.window.showErrorMessage(
                        `Created "${fileName}", but could not save its initial contents to disk.`
                    );
                    return;
                }
            }
        } catch (err) {
            await vscode.window.showErrorMessage(
                formatFileSystemError(err, `saving "${fileName}"`)
            );
            return;
        }

        try {
            await vscode.commands.executeCommand('vscode.openWith', fileUri, 'lixsketch.editor');
        } catch (err) {
            await vscode.window.showErrorMessage(
                `Created "${fileName}", but failed to open the editor${err?.message ? `: ${err.message}` : '.'}`
            );
        }
        return;
    }
}

function activate(context) {
    // Register the custom editor provider for .lixsketch files
    const provider = new LixSketchEditorProvider(context);
    context.subscriptions.push(
        vscode.window.registerCustomEditorProvider(
            'lixsketch.editor',
            provider,
            {
                webviewOptions: { retainContextWhenHidden: true },
                supportsMultipleEditorsPerDocument: false,
            }
        )
    );

    // Register the "New Diagram" command
    context.subscriptions.push(
        vscode.commands.registerCommand('lixsketch.newDiagram', createNewDiagram)
    );

    console.log('[LixSketch] Extension activated');
}

function deactivate() {}

module.exports = {
    activate,
    deactivate,
    createNewDiagram,
    validateDiagramName,
    normalizeDiagramName,
};
