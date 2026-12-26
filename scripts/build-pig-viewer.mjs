import fs from 'node:fs';
import path from 'node:path';
import {gzipSync} from 'node:zlib';
import {build} from 'esbuild';

export async function buildPigViewer() {
  const root = path.resolve('design/assets/pig3d/quadruped');
  const vendor = path.resolve('design/tools/vendor');
  const result = await build({
    entryPoints:['apps/console/src/model.js'], minify:true, bundle:true, write:false,
    target:'es2022', legalComments:'inline',
    plugins:[{name:'pig-vendor',setup(tool) {
      tool.onResolve({filter:/^three$/},()=>({path:path.join(vendor,'three.module.js')}));
      tool.onResolve({filter:/BufferGeometryUtils\.js$/},()=>({path:path.join(vendor,'BufferGeometryUtils.js')}));
    }}],
  });
  const payload = gzipSync(fs.readFileSync(path.join(root,'PIG-Quadruped.glb'))).toString('base64');
  const html = fs.readFileSync('apps/console/src/model.html','utf8')
    .replace('__PAYLOAD__',()=>payload)
    .replace('__BUNDLE__',()=>result.outputFiles[0].text);
  fs.writeFileSync(path.join(root,'PIG-Viewer.html'),html);
  return html;
}
