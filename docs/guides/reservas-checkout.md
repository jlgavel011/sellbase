# Reservas de checkout y expiración de Stripe

[English](checkout-reservations.md)

Sellbase conserva el stock y los horarios de un checkout de Stripe hasta confirmar que el proveedor ya no puede cobrar esa sesión. Ni el reloj local ni un error HTTP prueban que se pueda liberar una reserva.

## Ciclo de vida

| Situación                                                                | Resultado                                                                                                                                      |
| ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Se cumple el objetivo de 15 minutos de inventario o 35 minutos de citas  | Jobs consulta Stripe y solicita expirar la sesión si sigue abierta.                                                                            |
| Stripe confirma `expired`                                                | Libera juntos la sesión, el inventario y las citas apartadas.                                                                                  |
| Webhook verificado de expiración o fallo definitivo de un pago asíncrono | Libera una sola vez. Un rechazo de tarjeta que permite reintentar no es definitivo.                                                            |
| Stripe responde `complete`, incluso con pago asíncrono pendiente         | Conserva la reserva hasta recibir el resultado definitivo del pago por webhook.                                                                |
| El webhook de pago tarda o se repite                                     | Conserva la reserva hasta el primer evento verificado; los siguientes no duplican pedido ni consumo.                                           |
| Fallan creación, consulta, expiración o credenciales                     | Conserva la reserva. Jobs reintenta sesiones abiertas con ID conocido; una creación incierta sin ID necesita un webhook o conciliación manual. |

Stripe exige al menos 30 minutos para la expiración programada, pero permite expirar antes una sesión abierta mediante su API. Sellbase sigue solicitando al menos 31 minutos al crear Checkout y jobs cancela explícitamente al cumplir el objetivo local. Si jobs no corre, el stock sigue reservado hasta confirmar el resultado del proveedor. Fuentes: [inventario limitado](https://docs.stripe.com/payments/checkout/managing-limited-inventory) y [API de expiración](https://docs.stripe.com/api/checkout/sessions/expire).

Jobs procesa entregas y notificaciones antes de conciliar Stripe. Cada operación de expiración tiene un límite de cinco segundos y la conciliación dispone de diez segundos por ejecución. Una caída del proveedor no bloquea la entrega de pedidos; las sesiones restantes conservan su hold para el siguiente intento.

El `expires_at` de Sellbase indica cuándo solicitar la cancelación; no garantiza cuándo vuelve a estar disponible el artículo. Después de expirar, se debe iniciar otro checkout y reservar de nuevo; el enlace anterior no sirve para recuperar la compra.

## Actualizar una instalación

1. Respalda la base y pausa nuevos checkouts. Revisa las sesiones que ya estaban expiradas localmente antes de esta corrección: la migración no recupera stock que la versión anterior ya liberó.
2. Ejecuta `sellbase upgrade --dry-run` con la versión que contiene la migración 0010, revisa el resultado y ejecuta `sellbase upgrade`. Aplica `0010_stripe_reservation_lifecycle.sql` **antes** de desplegar las funciones API, webhooks y jobs correspondientes. Las protecciones SQL también cubren instancias antiguas durante el despliegue.
3. Despliega las tres funciones. Comprueba que `sellbase doctor` informa esquema `0010`, llegan webhooks de Stripe y está configurado el cron de jobs. El cron que solo ejecuta SQL puede seguir activo: no libera reservas Stripe sin confirmación. Jobs ahora se activa por sesiones Stripe vencidas aunque no haya eventos pendientes en el outbox.
4. Antes de reabrir, concilia sesiones Stripe históricas expiradas localmente que aún puedan cobrarse. Expira en Stripe las abiertas sin pagar. Si ya se pagaron, reenvía su webhook firmado y revisa inventario y excepciones de pedidos. La migración no deshace ventas anteriores ni conflictos ya existentes.
5. En modo de prueba, reserva la última unidad, adelanta su plazo local y comprueba que otro cliente no pueda comprarla hasta confirmar la expiración. Retrasa también el webhook de pago y verifica que conserva la reserva. Ejecuta pgTAP, integración, Playwright y aceptación de instalación limpia antes de producción.

La migración añade `provider_status`, `provider_checked_at` y `provider_last_error` a la tabla existente, protegida por RLS. Las funciones reemplazadas conservan permisos privados. No cambia catálogo, precios, pedidos manuales, anticipos ni pagos de saldo. Los otros adaptadores conservan su expiración local: esta garantía se aplica al adaptador Stripe incluido.

## Conciliar una reserva retenida

Consulta de solo lectura:

```sql
select id, provider_session_id, provider_status, expires_at,
       provider_checked_at, provider_last_error
  from sellbase.checkout_sessions
 where provider = 'stripe' and status = 'open' and expires_at < now()
 order by expires_at;
```

Si `provider_status = 'complete'`, verifica el resultado del pago en Stripe y reenvía el evento firmado correspondiente: finalización, éxito asíncrono o fallo asíncrono. Ni jobs ni la página de regreso crean pedidos. Un pago pendiente puede durar más que la página de Checkout y conserva su hold.

Si hay ID con estado `unknown` u `open`, restaura la cuenta, modo test/live y credenciales correctos y vuelve a ejecutar jobs. La consulta verifica los IDs de tienda y checkout en metadata. Un 404, una clave equivocada, una desconexión o un timeout no prueban que la sesión sea imposible de pagar.

Si **falta el ID**, revisa el log de solicitudes de Stripe usando el UUID/idempotency key de Sellbase y su metadata. La creación pudo haber funcionado. Un webhook firmado posterior recupera el ID y consume o libera el hold. Si no llega, identifica y verifica la sesión existente, asocia su ID a esa única fila abierta usando una conexión privilegiada, y reintenta jobs o reenvía el evento de pago. Guarda evidencia del proveedor en el registro de auditoría. Si Stripe confirma que nunca creó una sesión, concilia esa reserva individual con un operador; no marques en masa sesiones desconocidas como fallidas o expiradas por su antigüedad o porque una búsqueda no las encontró.

No repitas una creación antigua para averiguar si existe: Stripe puede eliminar las claves de idempotencia después de 24 horas y el reintento podría crear otra sesión ([documentación](https://docs.stripe.com/api/idempotent_requests)). Un fallo de creación sin ID ni webhook puede retener inventario indefinidamente hasta que un operador lo resuelva. Esta limitación evita revender una pieza escasa ante un resultado incierto.

## Revertir

Prefiere una corrección hacia adelante: quitar estas protecciones restaura el riesgo de sobreventa. Si es imprescindible revertir, detén checkout y jobs, concilia las sesiones y restaura las funciones previas antes de quitar las tres columnas. El encabezado de la migración lista sus fuentes y `scripts/acceptance.mjs` prueba esa reversión y actualización en una base local de pruebas. Nunca ejecutes ese fixture en producción.
