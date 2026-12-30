import { board } from '../tests/fixtures/load-board.mjs';
import { replayInChild, MAX_RSS, KINDS } from '../src/trial-reader.mjs';
const f='/tmp/pk-'+process.pid+'.db'; const {db}=board(f); db.close();
const {state}=await replayInChild({dbFile:f,lanes:[{id:'main',catchAll:true,slots:1}],replay:KINDS.length*3,maxRss:MAX_RSS});
console.log(process.argv[2], state.peak, state.stopped);
