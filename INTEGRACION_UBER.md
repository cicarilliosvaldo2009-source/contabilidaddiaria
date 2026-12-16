# Sincronización de viajes Uber

La integración consulta la API oficial con el permiso de cada conductor. Una tarjeta de oferta no confirma un viaje. Solo se importan viajes con estado `completed` e identificador de Uber. Los pagos se consultan por separado y se vinculan por `trip_id`.

## Activación

1. Iniciar sesión en [Uber Developers](https://developer.uber.com/dashboard/) y crear una aplicación. Consultar la [página de Driver API](https://developer.uber.com/products/drivers) para solicitar acceso a `partner.trips` y `partner.payments`. Uber limita el acceso y puede rechazar la solicitud.
2. Registrar esta URL de redirección en la aplicación de Uber.

   `https://contabilidaddiaria.vercel.app/api/uber/callback`

3. En el proyecto de Vercel configurar estas variables de entorno para producción.

   - `UBER_CLIENT_ID` y `UBER_CLIENT_SECRET`, obtenidos de Uber Developers.
   - `SUPABASE_SERVICE_ROLE_KEY`, clave secreta del proyecto Supabase de Contabilidad Diaria. Solo debe estar en el servidor.
   - `UBER_TOKEN_KEY`, 32 bytes aleatorios codificados en Base64. Se usa para cifrar los tokens guardados.
   - `CRON_SECRET`, un secreto aleatorio independiente para el cron de Vercel.
   - `APP_ORIGIN` y `SUPABASE_URL` son opcionales si se usan el dominio y proyecto actuales.

   Para generar cada secreto aleatorio, ejecutar localmente `node -e "process.stdout.write(require('crypto').randomBytes(32).toString('base64'))"`. Guardarlos en Vercel y evitar compartirlos por chat o subirlos a Git.

4. Desplegar la versión con estos cambios. Las migraciones de `supabase/migrations` ya fueron aplicadas al proyecto Supabase actual. En otro proyecto hay que revisarlas y aplicarlas antes de usar la integración.
5. En la web, iniciar sesión y abrir Historial → Sincronización Uber. Elegir el conductor y la fecha inicial, conectar con Uber y autorizar los permisos. Cada cuenta de la web conecta una cuenta de conductor de Uber.
6. Para vincular Android, generar un código desde esa sección. En la app abrir Sincronización contable e ingresarlo antes de diez minutos. El teléfono recibe un token limitado a solicitar sincronizaciones, guardado mediante Android Keystore.

## Funcionamiento

La web puede sincronizar mientras está abierta. Vercel ejecuta un cron diario en producción y Android solicita comprobaciones mediante el planificador del sistema cuando hay red y durante la actividad de Uber. Android puede aplazar tareas según la batería y el sistema. La app no envía capturas ni textos de pantalla. La API de Uber es la fuente de confirmación, por lo que un viaje puede aparecer con demora.

El servidor pagina los resultados, guarda el progreso y vuelve a consultar las últimas 48 horas. La opción de revisar desde la fecha inicial repite la importación sin duplicar identificadores. Los viajes cancelados no se incorporan. Si Uber revoca la autorización, hay que desconectar y volver a conectar.

El importe mostrado es el pago de categoría `fare` que Uber informa como neto. El valor cobrado en efectivo se guarda por separado y no se suma automáticamente. Promociones, cargos y cancelaciones se conservan como pagos separados y aún no se incorporan al total de viajes. Si Uber no entrega el pago, el viaje figura como pendiente. La API puede devolver pagos vacíos para conductores de flotas.

Los viajes importados son visibles para los miembros del mismo equipo de la web. Los totales diarios y mensuales se muestran separados de las jornadas manuales existentes. Así se evita duplicar ingresos ya anotados. La conciliación de jornadas, gastos y promociones requiere definir cómo se contabilizan esos conceptos.
