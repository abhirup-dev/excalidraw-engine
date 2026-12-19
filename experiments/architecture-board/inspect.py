import json
for j in [1,2]:
 for e in json.load(open(f'part{j}.json')):
  print(e['id'],e['type'],e['x'],e['y'],e.get('text','')[:28])
