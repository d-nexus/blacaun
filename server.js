'use strict';

const { createApp } = require('./src/app');

const port = Number(process.env.PORT) || 3000;

try {
  const { app } = createApp();
  app.listen(port, () => {
    console.log(`Forja de Addons Minecraft escuchando en el puerto ${port}`);
  });
} catch (err) {
  console.error('No se pudo iniciar el servidor:', err.message);
  process.exit(1);
}
