import app from "./app.ts";

const port = Number(process.env.PORT || 5000);

const server = app.listen(port, () => {
    console.log(`Server is running on http://localhost:${port}`);
});