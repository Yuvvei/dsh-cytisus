import {defineConfig} from 'vite';
import react from '@vitejs/plugin-react';
import {realpathSync} from 'node:fs';
import {dirname} from 'node:path';
import {fileURLToPath} from 'node:url';

const root = dirname(realpathSync(fileURLToPath(import.meta.url)));
export default defineConfig({root,plugins:[react()],base:'./',build:{target:'safari17',sourcemap:false}});
