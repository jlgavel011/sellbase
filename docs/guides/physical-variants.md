# Physical specifications for variants

## English

Each physical variant has its own weight (`weight_g`), dimensions (`length_cm`, `width_cm`, `height_cm`), shipping requirement (`requires_shipping`) and optional customs code (`hs_code`). The admin and `product_get` return those values per variant.

Editing a product's title, price or inventory in the admin keeps its existing physical specifications. The Shipping card starts with the first variant's weight and shipping flag. Changing either shared control applies only that field to all variants; it preserves the other specifications. Reverting a control to its loaded value cancels that shared edit. Dimensions and customs codes are preserved even though the form does not expose controls for them.

Existing variant combinations retain their specifications when options are edited. New combinations inherit the first template variant's specifications, and product duplication preserves each variant's specifications.

For individual dimension, weight or customs-code changes, use `product_get` followed by `product_upsert` with the variant IDs. Keep the other variants in the request, since omitted variants are archived. Omit `physical` entirely to leave a variant's specifications unchanged. When supplying `physical`, include its weight, all three dimensions and shipping flag; `hs_code` behaves as follows:

- A string sets or replaces the customs code.
- `null` clears it.
- An omitted code preserves the stored value on update and becomes null on creation.

Upgrade both the API and admin with `sellbase upgrade` to receive this behavior. It cannot reconstruct values that an older editor already overwrote.

## Español

Cada variante física tiene su propio peso (`weight_g`), dimensiones (`length_cm`, `width_cm`, `height_cm`), indicador de envío (`requires_shipping`) y código aduanal opcional (`hs_code`). El admin y `product_get` devuelven estos datos por variante.

Cambiar el título, precio o inventario desde el admin conserva las especificaciones físicas. La tarjeta Envío comienza con el peso y el indicador de envío de la primera variante. Modificar uno de esos controles compartidos aplica solo ese campo a todas las variantes y conserva los demás datos. Volver al valor inicial cancela esa modificación compartida. Las dimensiones y los códigos aduanales se conservan aunque no tengan controles en el formulario.

Al editar las opciones, las combinaciones existentes conservan sus especificaciones. Las combinaciones nuevas heredan las de la primera variante usada como plantilla. Duplicar un producto conserva las especificaciones de cada variante.

Para modificar una variante individual, consulta `product_get` y envía `product_upsert` con los IDs de las variantes. Incluye las demás variantes: las omitidas se archivan. Omitir `physical` conserva las especificaciones. Si envías `physical`, incluye el peso, las tres dimensiones y el indicador de envío; un `hs_code` de texto reemplaza el código, `null` lo borra y omitirlo conserva el código existente (o usa null al crear una variante).

Actualiza la API y el admin con `sellbase upgrade`. La actualización no puede reconstruir valores que un editor anterior ya sobrescribió.
