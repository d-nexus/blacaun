# Forja de Addons Minecraft

Tienda y mini comunidad de addons para Minecraft Bedrock: subir addons (`.mcaddon`/`.mcpack`), descargarlos, dar me gusta, comentar, ver perfiles y hablar en el chat de la comunidad.

## Estructura

- `index.html` — interfaz web (catálogo, login, subida, detalle, perfiles, chat).
- `server.js` / `src/app.js` — servidor Express + SQLite (`node:sqlite`) + ficheros subidos.
- `seed/` — los 3 addons iniciales (Blacaun, Samsung Galaxy A50 y Blackout – Mi compañera) y sus portadas. Se importan la primera vez que arranca el servidor.
- `test/` — pruebas de API con `node --test`.
- `data/` — datos en tiempo de ejecución (base de datos, addons y portadas). Solo existe en el servidor; está ignorada por git.

## Desarrollo local

Requisitos: Node.js 22.13 o superior.

```bash
npm install
ADMIN_NICK=Admin ADMIN_PIN=2468 npm start
```

Abre `http://localhost:3000`. Los datos de prueba se guardan en `./data`.

Variables de entorno:

| Variable | Obligatoria | Descripción |
| --- | --- | --- |
| `ADMIN_NICK` | Sí | Apodo de la cuenta administradora (2–20 caracteres). |
| `ADMIN_PIN` | Sí | PIN de 4 dígitos de la cuenta administradora. Si se cambia y se reinicia, se actualiza el PIN del admin. |
| `PORT` | No | Puerto HTTP (por defecto `3000`). |
| `DATA_DIR` | No | Carpeta de datos (por defecto `./data`; en Docker `/app/data`). |

## Tests

```bash
npm test
```

Cubre catálogo inicial, registro/login/logout, subida y descarga con validaciones, likes, comentarios, perfiles, chat y permisos de borrado (autor/admin).

## Despliegue en Coolify

1. En el recurso de Coolify de este repositorio, cambia el tipo de despliegue a **Dockerfile** (o deja que Coolify detecte el `Dockerfile` de la raíz).
2. Define las variables de entorno:
   - `ADMIN_NICK` (apodo del administrador)
   - `ADMIN_PIN` (PIN de 4 dígitos)
3. Añade un **almacenamiento persistente** (volumen) de Coolify montado en `/app/data`.
   - Ahí se guardan la base de datos SQLite, los addons y las portadas, en el servidor de Coolify.
   - Sin este volumen, todo lo subido se perdería al redesplegar o reiniciar el contenedor.
4. El contenedor escucha en el puerto `3000`; Coolify debe enrutar el dominio a ese puerto (lo detecta por `EXPOSE 3000`).
5. Guarda y redespliega.

### Notas de seguridad y moderación

- Los usuarios se registran solo con apodo y PIN de 4 dígitos; no se piden correo ni datos personales.
- Los PIN se guardan con hash (`scrypt`) y las sesiones con cookie `HttpOnly`.
- Los addons se publican al instante. El administrador (y el autor de cada contenido) puede borrar addons, comentarios y mensajes desde la propia web.
- El chat es una sala pública para usuarios registrados, sin mensajes privados.
- Límites: 50 MB por addon, 5 MB por portada, 500 caracteres por comentario/mensaje.
- Para hacer copia de seguridad basta con copiar la carpeta `/app/data` del contenedor/volumen.
