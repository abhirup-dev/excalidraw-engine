from lib import *
head(0,'Seven layers, one request','Sender reads down. Receiver reads up. The middle column names the job, the right shows an example.')
for j,(name,job,eg) in enumerate([
('Application','What does the app ask for?','HTTP GET /board'),
('Presentation','How are the bytes represented?','UTF-8 text, TLS encryption'),
('Session','How does the conversation resume?','Session state and checkpoints'),
('Transport','Which process gets the bytes?','TCP to port 443, ordered delivery'),
('Network','Which host and which path?','IP addresses and routing'),
('Data link','How does it reach the next hop?','Wi-Fi frame and MAC addresses'),
('Physical','How do bits travel through a medium?','Radio waves, light or voltage')]):
 y=128+j*89;box(0,y,1250,77,j);txt(22,y+18,7-j,32,dark[j]);txt(85,y+19,name,29,dark[j]);txt(342,y+23,job,22);txt(830,y+23,eg,22)
txt(0,782,'In real TCP/IP software, layers 5–7 often share the application stack. TLS is an example, not a rigid OSI boundary.',21,mute)
for i in range(7):json.dump(D[(0 if not i else 3+4*i):(3+4*i+4 if i<6 else None)],open(f'layer{i}.json','w'))
