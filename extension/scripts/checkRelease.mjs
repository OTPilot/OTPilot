// `make zip`: a release must carry no development switch.
import { readFileSync } from 'fs';

const file = process.argv[2];
const config = new Function(`${readFileSync(file, 'utf8')}\n;return CONFIG;`)();
if ('DEV_LOCAL_WEBMAIL' in config) {
  console.error(`${file}: remove DEV_LOCAL_WEBMAIL, it is for development only`);
  process.exit(1);
}
