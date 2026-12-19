import json,sys
s=json.load(open(sys.argv[1]))['elements']
for e in s:
 if e['type']!='text':continue
 right=e['x']%1050+e['width'];bottom=e['y']%1070+e['height']
 if right>945 or bottom>1000: print(e['id'],round(right),round(bottom),e['text'][:36])
