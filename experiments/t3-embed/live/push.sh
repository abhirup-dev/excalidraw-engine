set -eu
cd "$(dirname "$0")"
ssh vpsme 'cd /tmp/t3-board.gP3tf96j; export EXPRESS_SERVER_URL=http://127.0.0.1:19847/b/t3-lab-gp3tf96j; tools/node_modules/@oven/bun-linux-x64/bin/bun src/board/cli.ts add >last-add.json && python3 -c "import json;d=json.load(open(\"last-add.json\"));print(d.get(\"count\"),str(d.get(\"warnings\",[]))[:150])"' < "$1"
