import { prepareServer } from './reset-server';

// --if-empty: only seed when the database has no Vendure schema yet (Docker seed job).
// --fresh: ignore the cached snapshot, populate from scratch and replace the snapshot.
prepareServer({
    ifEmpty: process.argv.includes('--if-empty'),
    fresh: process.argv.includes('--fresh'),
}).catch(err => {
    console.error(err);
    // Exit explicitly: a failed populate leaves the bootstrapped app running.
    process.exit(1);
});
