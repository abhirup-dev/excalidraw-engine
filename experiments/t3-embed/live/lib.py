import json,math
D=[]
ink='#212529'; mute='#495057'
dark=['#6741d9','#9c36b5','#c2255c','#d9480f','#087f5b','#1864ab','#0b7285']
pale=['#e5dbff','#f3d9fa','#ffdeeb','#ffe8cc','#c3fae8','#d0ebff','#c5f6fa']
def begin(n):
 global X,Y,N
 X=460+(n%3)*1340;Y=210+(n//3)*920;N=n;D.clear()
def obj(t,x,y,c=ink,**kw):
 d=dict(id=f'osi-{N}-{len(D)}',type=t,x=X+x,y=Y+y,strokeColor=c,roughness=0,strokeWidth=1,**kw);D.append(d);return d
def txt(x,y,s,z=22,c=ink):
 return obj('text',x,y,c,text=str(s),fontFamily='helvetica',fontSize=z)
def box(x,y,w,h,i=0,t='rectangle',fill=None):
 return obj(t,x,y,dark[i],width=w,height=h,fillStyle='solid',backgroundColor=fill or pale[i])
def line(x,y,a,b,i=5,arrow=False):
 return obj('arrow' if arrow else 'line',x,y,dark[i],points=[[0,0],[a-x,b-y]],width=abs(a-x),height=abs(b-y))
def head(n,title,sub):
 begin(n);txt(0,0,f'{n+1:02}    {title}',36,dark[n%7]);txt(0,55,sub,22,mute);line(0,102,1250,102,n%7)
def save():
 json.dump(D,open(f'p{N}.json','w'))
