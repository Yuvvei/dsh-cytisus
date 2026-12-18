import {isMainModule} from './entrypoint.mjs';
import {readFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {resolve, join} from 'node:path';

export const PRODUCT = 'Cytisus';
export const VERSION = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).workbenchVersion;

export function resolveDefaultDataDir(homeDirectory=homedir()) {
  return resolve(process.env.DSH_HOME || join(homeDirectory,'.dsh'),'cytisus-data');
}

const explicitIndex=process.argv.indexOf('--data-dir');
export const DEFAULT_DATA_DIR = explicitIndex>=0&&process.argv[explicitIndex+1]
  ? resolve(process.argv[explicitIndex+1]) : resolveDefaultDataDir();
if(isMainModule(import.meta.url))process.stdout.write(DEFAULT_DATA_DIR+'\n');
