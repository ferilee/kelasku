# webkelas

To install dependencies:

```bash
bun install
```

## Running the Application

To run the full application, you need to start both the backend API and the frontend UI servers:

### 1. Start the Backend API (Hono)
Runs on `http://localhost:3000` by default.
```bash
bun run dev
```

### 2. Start the Frontend UI (Vite)
Runs on `http://localhost:5173` by default and proxies `/api` requests to the backend.
```bash
bun run dev:ui
```

After starting both, open [http://localhost:5173](http://localhost:5173) in your browser.

## Database Setup (Drizzle ORM)

If you modify the database schema:
* Push schema changes directly to the SQLite database (`sqlite.db`):
  ```bash
  bun run db:push
  ```
* Generate migrations:
  ```bash
  bun run db:generate
  ```


## Akun pertama dan login

Tidak ada akun atau kata sandi bawaan. Pada basis data kosong, isi
`WEBKELAS_INITIAL_ADMIN_IDENTIFIER` dan `WEBKELAS_INITIAL_ADMIN_PASSWORD`
(10–128 karakter; `WEBKELAS_INITIAL_ADMIN_NAME` opsional) sebelum start
pertama, lalu kosongkan lagi sesudah admin pertama berhasil masuk. Basis
data yang sudah berisi mengabaikan variabel itu.

Siswa masuk dengan akun RUAS; kata sandi lokal baris siswa acak dan tidak
diketahui siapa pun. Akun guru/BK baru diberi kata sandi awal minimal 10
karakter oleh pembuatnya, disampaikan langsung, lalu diganti pemiliknya
sesudah masuk. Semua jalur login dibatasi 5 kegagalan per 15 menit per IP
dan identitas.
