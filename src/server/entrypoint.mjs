import {realpathSync} from 'node:fs';
import {fileURLToPath} from 'node:url';

// Native launchers and installations may resolve directory aliases differently.
export function isMainModule(metaUrl) {
  try{return Boolean(process.argv[1]&&realpathSync(process.argv[1])===fileURLToPath(metaUrl));}
  catch{return false;}
}
