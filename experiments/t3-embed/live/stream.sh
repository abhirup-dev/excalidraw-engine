set -eu
for n in 6 7 8 9 10 11; do
python3 - "$n" <<'PY'
import json,sys
d=json.load(open('p'+sys.argv[1]+'.json'))
for j in range(0,len(d),175):json.dump(d[j:j+175],open('batch%02d-%02d.json'%(int(sys.argv[1]),j//175),'w'))
PY
for f in batch$(printf '%02d' $n)-*.json; do echo "$f"; bash push.sh "$f"; done
done
