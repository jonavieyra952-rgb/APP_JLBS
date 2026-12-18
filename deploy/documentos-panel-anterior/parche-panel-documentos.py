# Agrega la seccion "Documentos" (menu Personal) al panel anterior compilado.
# Uso: python parche-panel-documentos.py <carpeta assets origen> <carpeta assets destino>
import pathlib
import sys

src, dst = pathlib.Path(sys.argv[1]), pathlib.Path(sys.argv[2])
NAMES = ['index-Dr_zZkEZ-op', 'html2canvas-BnbVZfmf-op', 'index.es-DhH05S4Q-op']


def b(x):
    return x.replace('~', '`').encode('ascii')


def rep(s, old, new):
    assert s.count(b(old)) == 1, (s.count(b(old)), old)
    return s.replace(b(old), b(new))


for name in NAMES:
    s = (src / f'{name}.js').read_bytes()
    if name.startswith('index-'):
        # menu
        s = rep(s, '{key:~comunicados~,label:~Comunicados~,',
                '{key:~documentos~,label:~Documentos~,count:0,desc:~Revisa los documentos enviados por guardias, supervisores y operativos~,icon:hl},'
                '{key:~comunicados~,label:~Comunicados~,')
        s = rep(s, 'keys:[~usuarios~,~crear-usuario~,~asistencias~,~descansos~]',
                'keys:[~usuarios~,~crear-usuario~,~documentos~,~asistencias~,~descansos~]')
        # contenido
        s = rep(s, 'case~descansos~:return Sa();',
                'case~descansos~:return Sa();case~documentos~:return(0,Y.jsx)(JlbsDocs,{token:i});')
        s = rep(s, 'function fX(){',
                'function JlbsDocs({token:e}){let t=(0,v.useRef)(null);(0,v.useEffect)(()=>{'
                'let o=window.location.origin,n=()=>{t.current&&t.current.contentWindow&&t.current.contentWindow.postMessage({type:~jlbs-docs-token~,token:e},o)},'
                'r=a=>{a.origin===o&&t.current&&a.source===t.current.contentWindow&&a.data&&a.data.type===~jlbs-docs-ready~&&n()};'
                'window.addEventListener(~message~,r);n();return()=>window.removeEventListener(~message~,r)},[e]);'
                'return(0,Y.jsx)(~iframe~,{ref:t,src:~/documentos-panel/~,title:~Documentos del personal~,'
                'style:{display:~block~,width:~100%~,height:~calc(100vh - 130px)~,minHeight:~560px~,border:0,borderRadius:~16px~,background:~#fff~}})}'
                'function fX(){')
    for n in NAMES:
        s = s.replace(f'./{n}.js'.encode(), f'./{n}2.js'.encode())
    (dst / f'{name}2.js').write_bytes(s)
    print('ok', f'{name}2.js', len(s))
