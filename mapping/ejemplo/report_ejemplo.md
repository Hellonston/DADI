# Mapping de 127.0.0.1
Tarea: Operador de bodega crea y anula órdenes

22 requests en el HAR, 19 tras el filtro determinista, 7 endpoints únicos, 4 críticos.
Descartadas: {'estatico': 2, 'telemetria': 1}

## login
- **POST** `http://127.0.0.1:8765/api/auth/login` rol=auth crítico=0.8 (heuristic)
  - disparado por: submit en form "Ingresar"
  - depende de: -

## buscar producto
- **GET** `http://127.0.0.1:8765/api/products` rol=business_read crítico=0.7 (heuristic)
  - disparado por: click en button "Buscar producto"
  - depende de: header.authorization <- POST /api/auth/login (token)

## crear orden
- **POST** `http://127.0.0.1:8765/api/orders` rol=business_write crítico=0.9 (heuristic)
  - disparado por: click en button "Crear orden"
  - depende de: body.sku <- GET /api/products (items[0].sku); header.x-csrf-token <- POST /api/auth/login (csrf); header.authorization <- POST /api/auth/login (token)

## anular orden
- **DELETE** `http://127.0.0.1:8765/api/orders/{id}` rol=business_write crítico=0.9 (heuristic)
  - disparado por: click en button "Anular orden"
  - depende de: path <- POST /api/orders (order_id); header.x-csrf-token <- POST /api/auth/login (csrf); header.authorization <- POST /api/auth/login (token)

