from lib import *
head(1,'Encapsulation  /  adding envelopes','Read downward. Each layer treats the unit above it as payload. Widths here are schematic.')
for j,(name,parts) in enumerate([('Message',['HTTP data']),('Record',['TLS','Encrypted data','Tag']),('Segment',['TCP','TLS record']),('Packet',['IP','TCP segment']),('Frame',['Ethernet','IP packet','FCS']),('Signal',[]) ]):
 y=144+j*103;txt(0,y+16,name,26,dark[j]);x=415-39*j
 for p in parts:
  w= (375+j*68) if p in ['HTTP data','Encrypted data','TLS record','TCP segment','IP packet'] else 148
  i={'TCP':3,'IP':4,'Ethernet':5,'FCS':5,'HTTP data':0,'Tag':1,'TLS':1}.get(p,(j-1)%7)
  box(x,y,w,69,i);txt(x+17,y+19,p,24);x+=w+4
 if j==5:
  prev=0
  for k in range(44):
   v=(k*19%13)<6;x=215+k*22
   if v!=prev:line(x,y+15+prev*37,x,y+15+v*37,6)
   line(x,y+15+v*37,x+22,y+15+v*37,6);prev=v
txt(0,782,'A receiver reverses the process. A large TLS record can span multiple TCP segments.',22,mute);save()
head(2,'Sequence  /  a new HTTPS connection','One possible flow with DNS, TCP and TLS 1.3. This example uses HTTP/1.1, not QUIC.')
for i,name in enumerate(['Phone','Resolver','Web server']):
 x=50+i*490;box(x,128,172,56,i);txt(x+23,140,name,25);line(x+86,184,x+86,755,i)
for j,(a,b,s) in enumerate([(0,1,'DNS query'),(1,0,'IP address'),(0,2,'TCP SYN'),(2,0,'SYN + ACK'),(0,2,'ACK and TLS ClientHello'),(2,0,'ServerHello, certificate and Finished'),(0,2,'Finished, then encrypted HTTP GET'),(2,0,'Encrypted HTTP 200 and board data')]):
 y=245+j*69;line(136+490*a,y,136+490*b,y,[0,0,3,3,1,1,1,0][j],True);txt(165,y-31,s,21)
txt(0,782,'The resolver supplies the address. The phone opens a separate connection to the server.',22,mute);save()
head(3,'Routing  /  what changes at each hop?','Illustrative IPv4 route without NAT. The link envelope changes, while the end hosts stay the same.')
for j,s in enumerate(['Phone','Router A','Router B','Server']):
 x=10+336*j;box(x,153,210,100,4);txt(x+34,186,s,28)
 if j<3:line(x+213,203,x+330,203,4,True)
for j,s in enumerate(['Phone → A','A → B','B → Server']):
 x=12+j*419;box(x,326,386,340,5);txt(x+23,351,s,28,dark[5]);txt(x+23,416,'Link destination',21);txt(x+23,450,['Router A','Router B','Server'][j],26,dark[5]);box(x+23,510,340,123,4);txt(x+39,526,'IP   192.0.2.8 → 198.51.100.7',21);txt(x+39,575,'TTL   '+str(64-j),24,dark[4])
txt(0,766,'Every forwarding router reduces the IPv4 time to live (TTL). At zero the packet is discarded.',22);save()
head(4,'Timing  /  where the wait goes','Illustrative cold load in milliseconds. These are teaching values, not measurements from this session.')
for k in range(10):
 x=264+k*101;line(x,163,x,735,6);txt(x-10,123,k*50,19)
for j,(s,a,b) in enumerate([('DNS lookup',0,30),('TCP handshake',30,90),('TLS handshake',90,150),('Request transit',150,180),('Server work',180,210),('First bytes',210,240),('Transfer',240,360),('Paint',360,410)]):
 y=184+68*j;txt(0,y+5,s,23);box(264+a*2.02,y,(b-a)*2.02,40,j%7);txt(276+b*2.02,y+6,str(b-a),19)
txt(0,780,'A warm connection can skip DNS, TCP setup and the full TLS handshake.',23);save()
