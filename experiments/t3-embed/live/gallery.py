from lib import *
head(5,'Visual glossary  /  seven layers','Each illustration is an embedded 640 × 640 PNG. Drag the image separately from its editable caption.')
for j,s in enumerate(['Application','Presentation','Session','Transport','Network','Data link','Physical']):
 x=18+(j%4)*313;y=153+(j//4)*320;txt(x,y+195,str(7-j)+'   '+s,24,dark[j]);txt(x,y+235,['Request a page','Encode and protect','Maintain context','Deliver a stream','Find a route','Reach a neighbor','Transmit signals'][j],20)
save()
