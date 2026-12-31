const fs=require('node:fs');
const path=require('node:path');

const sibling=(name)=>path.resolve(__dirname,'../..',name);
const has=(name)=>fs.existsSync(sibling(name));
const codexRoot=has('codex-plugins')?sibling('codex-plugins/priors'):has('codex')?sibling('codex'):null;
const codexHooksRoot=has('codex-plugins')?sibling('codex-plugins/priors-hooks'):has('codex-hooks')?sibling('codex-hooks'):null;

module.exports={sibling,has,codexRoot,codexHooksRoot};
