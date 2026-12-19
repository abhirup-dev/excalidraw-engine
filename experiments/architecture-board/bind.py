import json
patch={}
def change(k,**kw):patch.setdefault(k,{}).update(kw)
for i in range(1,11):
 els=json.load(open(f'part{i}.json'))
 for e in els:
  if e['type']!='rectangle':continue
  labels=[t for t in els if t['type']=='text' and e['x']<=t['x']<e['x']+e['width'] and e['y']<=t['y']<e['y']+e['height']]
  if not labels:continue
  group='tile-'+e['id']
  change(e['id'],groupIds=[group],customData={'title':labels[0]['text'],'labelIds':[t['id'] for t in labels]})
  for t in labels:change(t['id'],groupIds=[group])
for n,a,b in [(9,'arch-1-3','engine'),(10,'arch-1-6','engine'),(14,'engine','arch-1-16'),(15,'engine','arch-1-19'),(22,'arch-1-19','arch-1-23')]:
 change('arch-1-'+str(n),start={'id':a},end={'id':b})
for n,a,b in [(6,3,7),(10,7,11)]:change(f'arch-2-{n}',start={'id':f'arch-2-{a}'},end={'id':f'arch-2-{b}'})
for n in (0,1,2):change(f'arch-9-{6+4*n}',start={'id':f'arch-9-{3+4*n}'},end={'id':f'arch-9-{7+4*n}'})
change('arch-1-28',text='Read each row left to right. Audit findings start at 07. The improvement plan starts at 09.')
change('arch-2-15',text='add → POST /api/elements/batch    |    share → mint an edit link in SQLite\ncamera focus → POST /api/camera    |    screenshot → POST /api/export/image')
json.dump({'update':[{'id':k,'set':v} for k,v in patch.items()]},open('bind.json','w'))
