# Mapping of 127.0.0.1:8770 (decided by: baseline)

40 requests in the HAR, 16 after universal rules, 8 critical.
Dropped by universal rules: {'static': 24}

Login: POST `http://127.0.0.1:8770/login.php` (page http://127.0.0.1:8770/); fields: usuario=secret, clave=secret

## intent: form "Buscar" GET /buscar.php  (`act_46` r1, verb: read, usage 50.0%)
- #13 **GET** `http://127.0.0.1:8770/buscar.php` business_read/read p=0.7
  - parameters: q; other fields: -

## intent: view /cliente.php?id={…}  (`act_47` r1, verb: read, usage 50.0%)
- #25 **GET** `http://127.0.0.1:8770/cliente.php` business_read/read p=0.7
  - parameters: id; other fields: -
- #28 **GET** `http://127.0.0.1:8770/api/saldo.php` business_read/read p=0.7
  - parameters: id; other fields: -
- #29 **GET** `http://127.0.0.1:8770/cliente.php` business_read/read p=0.7
  - parameters: id; other fields: -
- #32 **GET** `http://127.0.0.1:8770/api/saldo.php` business_read/read p=0.7
  - parameters: id; other fields: -
- #33 **GET** `http://127.0.0.1:8770/cliente.php` business_read/read p=0.7
  - parameters: id; other fields: -
- #36 **GET** `http://127.0.0.1:8770/api/saldo.php` business_read/read p=0.7
  - parameters: id; other fields: -

## log in  (connection, verb: auth, usage 0%)
- #3 **POST** `http://127.0.0.1:8770/login.php` auth/auth p=1.0
  - parameters: -; other fields: {'secret': 2}; opens first http://127.0.0.1:8770/

## Forms detected but not submitted (safe mode)
- **POST** `http://127.0.0.1:8770/guardar_cliente.php` on "Cliente ACME LTDA" button ['Guardar cambios'] fields: telefono (`act_48` r1, write)
- **POST** `http://127.0.0.1:8770/guardar_pedido.php` on "Nuevo pedido" button ['Crear pedido'] fields: cliente_id, producto, cantidad (`act_49` r1, write)
