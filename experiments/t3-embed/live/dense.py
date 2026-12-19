from lib import *
head(6,'Bits  /  read the first 32 bytes','A synthetic IPv4 header followed by the first 12 TCP bytes. Each column is one byte, most significant bit first.')
import struct
b=bytearray.fromhex('450000341234400040060000c0000208c6336407')
s=sum(struct.unpack('!10H',b));s=(s&65535)+(s>>16);b[10:12]=struct.pack('!H',65535-s)
b+=bytes.fromhex('c35001bb0000100000002000')
for k,v in enumerate(b):
 x=80+36*k;txt(x,147,'%02X'%v,19,dark[4 if k<20 else 3])
 for r in range(8):
  y=200+r*51
  if not k:txt(0,y+11,'b'+str(7-r),21)
  bit=(v>>(7-r))&1;i=4 if k<20 else 3
  box(x,y,30,44,i,fill=dark[i] if bit else pale[i]);txt(x+9,y+10,bit,18,'#ffffff' if bit else ink)
for x,w,i,s in [(80,714,4,'IPv4  •  20 bytes'),(800,426,3,'TCP  •  first 12 bytes')]:
 box(x,635,w,64,i);txt(x+25,653,s,23)
txt(0,759,'45 = IPv4, five 32-bit header words.   06 = TCP.   C3 50 = port 50000.   01 BB = port 443.',24);save()
head(7,'Fan-out  /  a network of 256 devices','A synthetic tree. One gateway, four distribution nodes, 32 access switches and 256 endpoints.')
for g in range(4):
 x=156+312*g;line(624,195,x,285,4);box(x-60,281,120,48,4);txt(x-33,292,'D '+str(g+1),22)
 for a in range(8):
  u=20+312*g+39*a;line(x,329,u,409,5);box(u-14,411,28,29,5)
  line(u,440,u,706,6)
  for k in range(8):
   v=472+33*k;box(u-10,v,20,20,6,'ellipse')
box(509,137,230,63,4);txt(554,151,'IP gateway',27);txt(0,762,'Green routes packets. Blue switches forward frames. Each cyan circle is a separate editable endpoint.',22);save()
head(8,'Traffic  /  a minute of activity','Synthetic traffic from 16 links sampled once per second. Darker cells mean higher utilization.')
for j in range(16):
 y=182+j*35;txt(0,y+4,'Link %02d'%(j+1),18)
 for k in range(60):
  x=102+k*19
  if j==0 and k%5==0:txt(x,136,str(k)+'s',18)
  v=.34+.2*math.cos(k*.21+j*.4)+.15*math.sin(k*.78-j*.79)+(.47 if 25<k<37 and j<11 else 0)
  level=max(0,min(4,int(v*5)))
  obj('rectangle',x,y,'transparent',width=17,height=31,fillStyle='solid',backgroundColor=['#e7f5ff','#a5d8ff','#4dabf7','#1971c2','#364fc7'][level])
txt(0,785,'Look for the shared burst around 30 s. High link utilization alone does not prove packet loss.',22);save()
head(9,'TCP  /  recovering a missing segment','Sequence numbers count bytes. Each block below stands for 100 bytes in a simplified TCP stream.')
for j,(s,blocks,ack) in enumerate([('1   First arrival',[0],100),('2   Gap at 100',[0,2],100),('3   Out of order',[0,2,3,4],100),('4   Retransmit',[0,1,2,3,4],500),('5   Stream continues',list(range(8)),800)]):
 y=203+j*106;txt(0,y+21,s,22)
 for k in range(8):
  x=270+k*99
  if not j:txt(x+6,142,k*100,19)
  if k in blocks:box(x,y,90,69,4 if k*100<ack else 5)
  else:box(x,y,90,69,2 if k==1 and j in [1,2] else 6,fill='#fff0f6' if k==1 and j in [1,2] else 'transparent')['strokeStyle']='dashed'
  if k==1 and j==3:txt(x+11,y+22,'RETRY',17)
 txt(1080,y+20,'ACK '+str(ack),23,dark[4])
txt(0,775,'Green is contiguous. Blue is buffered. The cumulative ACK identifies the next byte expected.',22);save()
head(10,'Diagnosis  /  follow the symptoms','Use the layers to narrow a problem. A symptom gives you a lead, not proof of a root cause.')
for j,(q,a) in enumerate([('No signal or carrier','Check power, radio coverage and cabling.'),('Local link fails','Check Wi-Fi association and local frame delivery.'),('No route to the host','Check the IP address, subnet and gateway.'),('Connection times out','Check the destination port and service availability.'),('Session keeps restarting','Check session expiry and resumption state.'),('Unreadable response','Check character encoding and TLS compatibility.'),('HTTP 404','Check the requested resource and URL.')]):
 y=133+94*j;i=6-j
 box(0,y,68,63,i,'ellipse');txt(24,y+15,j+1,25);box(99,y,418,63,i);txt(119,y+17,q,23);line(525,y+32,600,y+32,i,True);txt(628,y+17,a,22)
 if j<6:line(34,y+64,34,y+93,i,True)
save()
head(11,'Overhead  /  how much reaches the app?','One Ethernet frame, no VLAN or TCP options. Counts exclude preamble and interframe gap. No TLS in this example.')
for j,n in enumerate([20,50,100,250,500,1000,1460]):
 y=158+j*80;txt(0,y+12,str(n)+' B',22)
 x=126
 for i,v in [(5,14),(4,20),(3,20),(0,n),(5,4)]:
  w=955*v/(58+n);box(x,y,w,51,i);x+=w
 txt(1102,y+10,f'{100*n/(58+n):.1f}%',23,dark[0])
for j,(s,i) in enumerate([('Ethernet + FCS   18 B',5),('IPv4   20 B',4),('TCP   20 B',3),('App payload',0)]):
 x=j*310;box(x,747,22,22,i);txt(x+35,745,s,21)
save()
