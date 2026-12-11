import sys

src, dst = sys.argv[1], sys.argv[2]
s = open(src, 'rb').read()
BT = '`'


def b(x):
    return x.replace('~', BT).encode('ascii')


def rep(old, new, count=1):
    global s
    o, n = b(old), b(new)
    c = s.count(o)
    assert c == count, (c, old)
    s = s.replace(o, n)


def insert_before(anchor, text):
    global s
    a = b(anchor)
    assert s.count(a) == 1, anchor
    i = s.find(a)
    s = s[:i] + b(text) + s[i:]


# 1. estado local del area en el formulario Crear usuario
rep('let[w,T]=v.useState(!1),E=x.filter(',
    'let[w,T]=v.useState(!1),[jlbsArea,jlbsSetArea]=v.useState(~~),E=x.filter(')

# 2. validacion + titulo/descripcion de la seccion para operativo
rep('c===~supervisor~&&m===~especificos~&&g.length===0,P=c===~guard~?',
    'c===~supervisor~&&m===~especificos~&&g.length===0||c===~operativo~&&!jlbsArea.trim(),'
    'P=c===~operativo~?~Configuraci\\u00f3n del operativo~:c===~guard~?')
rep(',F=c===~guard~?~Define el turno',
    ',F=c===~operativo~?~El operativo no requiere turno, servicio ni unidad. Solo escribe el \\u00e1rea a la que ser\\u00e1 asignado.~:c===~guard~?~Define el turno')

# 3. al elegir operativo se limpian correo/turno/unidad/servicio (igual que admin)
rep('j=e=>{if(l(e),e===~admin~){', 'j=e=>{if(l(e),e===~admin~||e===~operativo~){')

# 4. opcion Operativo en el select de Crear usuario y en el de Editar usuario
rep('value:c,onChange:e=>j(e.target.value),children:[(0,Y.jsx)(~option~,{value:~guard~,children:~Guardia~}),(0,Y.jsx)(~option~,{value:~supervisor~,children:~Supervisor~}),',
    'value:c,onChange:e=>j(e.target.value),children:[(0,Y.jsx)(~option~,{value:~guard~,children:~Guardia~}),(0,Y.jsx)(~option~,{value:~supervisor~,children:~Supervisor~}),(0,Y.jsx)(~option~,{value:~operativo~,children:~Operativo~}),')
rep('children:[(0,Y.jsx)(~option~,{value:~guard~,children:~Guardia~}),(0,Y.jsx)(~option~,{value:~supervisor~,children:~Supervisor~}),(0,Y.jsx)(~option~,{value:~admin~,children:~Administrador~})]})]}),(0,Y.jsxs)(~div~,{className:~col-12 col-md-6~,children:[(0,Y.jsx)(~label~,{className:~form-label admin-label~,children:~Estado~})',
    'children:[(0,Y.jsx)(~option~,{value:~guard~,children:~Guardia~}),(0,Y.jsx)(~option~,{value:~supervisor~,children:~Supervisor~}),(0,Y.jsx)(~option~,{value:~operativo~,children:~Operativo~}),(0,Y.jsx)(~option~,{value:~admin~,children:~Administrador~})]})]}),(0,Y.jsxs)(~div~,{className:~col-12 col-md-6~,children:[(0,Y.jsx)(~label~,{className:~form-label admin-label~,children:~Estado~})')

# 5. texto "Usuario de acceso" para operativo (Oper01, Oper02...)
i = s.find(b'como Admin01, Admin02')
assert i > 0 and s.count(b'como Admin01, Admin02') == 1
j = s.rfind(b(':(0,Y.jsx)(~div~,{className:~small text-muted~,children:~'), 0, i)
assert 0 < i - j < 120
s = s[:j + 1] + b('c===~operativo~?(0,Y.jsx)(~div~,{className:~small text-muted~,children:~Se generar\\u00e1 autom\\u00e1ticamente como Oper01, Oper02, etc.~}):') + s[j + 1:]

# 6. campo AREA dentro de la seccion de configuracion
insert_before('c===~admin~&&(0,Y.jsx)(~div~,{className:~alert alert-light border mb-0~',
              'c===~operativo~&&(0,Y.jsxs)(~div~,{children:[(0,Y.jsx)(~label~,{className:~form-label~,children:~\\u00c1rea~}),'
              '(0,Y.jsx)(~input~,{type:~text~,className:~form-control~,maxLength:120,placeholder:~Ej. Recursos Humanos, Monitoreo, Log\\u00edstica~,'
              'value:jlbsArea,onChange:e=>{jlbsSetArea(e.target.value),window.__jlbsNewUserArea=e.target.value}}),'
              '(0,Y.jsx)(~div~,{className:~form-text~,children:~Escribe el \\u00e1rea a la que ser\\u00e1 asignado el operativo.~})]}),')

# 7. texto del boton
rep('Crear ${c===~guard~?~guardia~:c===~supervisor~?~supervisor~:~administrador~}',
    'Crear ${c===~guard~?~guardia~:c===~supervisor~?~supervisor~:c===~operativo~?~operativo~:~administrador~}')

# 8. enviar area al backend al crear
rep('supervisor_servicio_ids:n&&Kt===~especificos~?Jt.map(e=>Number(e)).filter(e=>Number.isInteger(e)&&e>0):[]})}),s=await o.json()',
    'supervisor_servicio_ids:n&&Kt===~especificos~?Jt.map(e=>Number(e)).filter(e=>Number.isInteger(e)&&e>0):[],'
    'area:Bt===~operativo~?String(window.__jlbsNewUserArea||~~).trim():null})}),s=await o.json()')

# 9. etiquetas de rol en la tabla de usuarios
rep('e.role===~supervisor~?~Supervisor~:~Administrador~}', 'e.role===~supervisor~?~Supervisor~:e.role===~operativo~?~Operativo~:~Administrador~}')
rep('e.role===~supervisor~?~Supervisor~:~Admin~}', 'e.role===~supervisor~?~Supervisor~:e.role===~operativo~?~Operativo~:~Admin~}')

open(dst, 'wb').write(s)
print('ok', len(s))
