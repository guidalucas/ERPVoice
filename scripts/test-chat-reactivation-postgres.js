import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import EmbeddedPostgres from 'embedded-postgres';
import { Client } from 'pg';
import * as db from '../server/postgresDatabase.js';
import { runUniversalDraftChecks } from './universal-draft-postgres-checks.js';
import { runUniversalMetaChecks } from './universal-meta-postgres-checks.js';

// Isolated conversation checks; never use a configured external database.
const socket=net.createServer();
await new Promise(resolve=>socket.listen(0,'127.0.0.1',resolve));
const port=socket.address().port;
await new Promise(resolve=>socket.close(resolve));
const parent=await fs.realpath(os.tmpdir());
const directory=await fs.mkdtemp(path.join(parent,'stocky-chat-pg-'));
const postgres=new EmbeddedPostgres({databaseDir:directory,user:'postgres',password:'local-test',port,persistent:true,
  onLog:()=>{},onError:()=>{},initdbFlags:['--encoding=UTF8','--locale=C']});
let sql,checks=0;
const originalFetch=globalThis.fetch;
const check=async(name,run)=>{await run();checks++;console.log(`PASS ${name}`);};
try {
  await postgres.initialise();await postgres.start();
  const connectionString=`postgresql://postgres:local-test@127.0.0.1:${port}/postgres`;
  for(const key of ['SUPABASE_DATABASE_URL','DATABASE_URL','POSTGRES_URL','POSTGRES_CONNECTION_STRING']) process.env[key]=connectionString;
  process.env.POSTGRES_SSL='false';
  await db.migrateDatabase();
  sql=new Client({connectionString});await sql.connect();
  await runUniversalDraftChecks({db,sql,check});
  await runUniversalMetaChecks({db,sql,check});
  console.log(`Chat PostgreSQL integration: ${checks} checks passed.`);
} finally {
  globalThis.fetch=originalFetch;
  await db.closeDatabase();if(sql) await sql.end();
  if(process.platform==='win32'&&postgres.process) {
    const {pg_ctl}=await import('@embedded-postgres/windows-x64');
    await promisify(execFile)(pg_ctl,['-D',directory,'-m','fast','-w','stop'],{windowsHide:true});
    postgres.process=undefined;
  }
  await postgres.stop();
  const target=await fs.realpath(directory);
  if(path.dirname(target).toLowerCase()!==parent.toLowerCase()||!path.basename(target).startsWith('stocky-chat-pg-')) throw new Error('UNSAFE_FIXTURE_CLEANUP_PATH');
  await fs.rm(target,{recursive:true,force:true});
}
