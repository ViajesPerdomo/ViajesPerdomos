const APK_FILENAME = 'app.apk';
const APK_PATH = path.join(__dirname, APK_FILENAME);

app.get('/descargar-apk', (req, res) => {
  res.download(APK_PATH, 'Perdomos.apk', (err) => {
    if (err) {
      console.error('❌ Error al descargar APK:', err.message);
      if (!res.headersSent) {
        res.status(404).json({ error: 'APK no disponible. Contacta al administrador.' });
      }
    }
  });
});
