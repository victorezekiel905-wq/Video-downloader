// Is this the installed app (true) or a developer copy (false)?
// Installed copies always run from app.asar (the onlyLoadAppFromAsar fuse makes sure of it), and the
// asar file can't be edited (the asar integrity fuse). app.isPackaged alone is NOT trusted: it only
// looks at the .exe's file name, so renaming SwiftCipher.exe to electron.exe would fake a developer copy
// and switch the developer-only options back on.
const path = require('path');
const { app } = require('electron');

module.exports = app.isPackaged || __dirname.split(path.sep).includes('app.asar');
