# Mapping de 127.0.0.1 (decidido por: baseline)

40 requests en el HAR, 16 tras reglas universales, 8 críticas.
Descartadas por reglas universales: {'estatico': 24}

## intención: ver /cliente.php?id={…}  (verbo: read, uso 60.0%)
- #28 **GET** `http://127.0.0.1:8770/cliente.php` business_read/read p=0.7
  - depende de: -
- #31 **GET** `http://127.0.0.1:8770/api/saldo.php` business_read/read p=0.7
  - depende de: -

## intención: iniciar sesión  (verbo: auth, uso 20.0%)
- #3 **POST** `http://127.0.0.1:8770/login.php` auth/auth p=0.8
  - depende de: -

## intención: formulario "Buscar" GET /buscar.php  (verbo: read, uso 20.0%)
- #19 **GET** `http://127.0.0.1:8770/buscar.php` business_read/read p=0.7
  - depende de: -

## Formularios de escritura detectados, no enviados (modo seguro)
- **POST** `http://127.0.0.1:8770/guardar_pedido.php` en "Nuevo pedido" botón ['Crear pedido'] campos: cliente_id, producto, cantidad
- **POST** `http://127.0.0.1:8770/guardar_cliente.php` en "Cliente ACME LTDA" botón ['Guardar cambios'] campos: telefono
