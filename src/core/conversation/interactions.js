/** Questions an agent is waiting on, oldest first. */
export function createInteractions({ now }) {
  return {
    get items() { return Object.freeze([]); },
    request(event) {},
    resolve(event) {},
    settle(id, error) {},
    begin(id) { return false; },
    clear() {},
  };
}
