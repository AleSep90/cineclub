# Sincronización central de disponibilidad

Este repositorio conserva los resultados para que los navegadores no repitan el barrido completo de JustWatch.

## Cómo funciona

- GitHub Actions ejecuta scripts/sync-availability.mjs cada 6 horas y permite ejecución manual.
- El proceso lee el catálogo inicial de index.html.
- Consulta JustWatch desde el servidor de GitHub Actions, no desde el navegador.
- Guarda una ficha por título en data/availability/AR/.
- Genera índices y páginas de 50 títulos por plataforma en data/platforms/AR/.
- El sitio descarga el índice y la página solicitada; cada ficha descarga su registro puntual.

## Activar la primera sincronización

1. En GitHub, abrí la pestaña Actions del repositorio.
2. Habilitá GitHub Actions si está deshabilitado.
3. Abrí Actualizar disponibilidad de Cineclub.
4. Presioná Run workflow y ejecutalo sobre main.
5. Cuando finalice correctamente, se crearán las carpetas data/availability y data/platforms.

La tarea se repite automáticamente cada seis horas.

## Límites y honestidad de datos

La fuente principal de esta primera implementación es el catálogo público de JustWatch. Si JustWatch no devuelve una coincidencia exacta o bloquea la consulta, el proceso conserva el último dato guardado cuando existe; no inventa plataformas. Mercado Play aparecerá únicamente si la fuente devuelve ese proveedor con una oferta verificable. La sincronización no garantiza cobertura exhaustiva de todos los servicios o títulos.

La búsqueda se realiza para Argentina (AR). El frontend nunca recibe tokens privados.
