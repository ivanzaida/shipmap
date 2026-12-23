# shipmap-updater

What [`shipmap-sdk`](https://crates.io/crates/shipmap-sdk) is built on: the
signed manifest and channel head formats of
[Shipmap](https://github.com/ivanzaida/shipmap), verified downloads, and the
installer adapters for Windows, macOS and Linux.

Apps use `shipmap-sdk`, which re-exports the types they need. The two are
released together, and each version of the SDK takes exactly its own version of
this crate.

## License

MIT. It covers this crate and `shipmap-sdk`, not the rest of the Shipmap
repository.
