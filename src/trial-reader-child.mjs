// The process the reader trial replays in (src/trial-reader.mjs, replayInChild): its arguments come on standard input as one JSON object,
// its answer goes out as the last line of standard output. Its memory is the trial's own, so the 1 GB limit counts the reader and nothing else.
import { replayReader, readerHoldBack } from './trial-reader.mjs';

let text = '';
process.stdin.setEncoding('utf8');
for await (const c of process.stdin) text += c;
const { dbFile, lanes, replay, maxRss } = JSON.parse(text);
const { out, state } = await replayReader({ dbFile, lanes, replay: replay ?? undefined, maxRss, holdBack: readerHoldBack(dbFile) });
process.stdout.write(`${JSON.stringify({ out, state })}\n`);
process.exit(0);
