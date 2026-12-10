interface StackNode<T> {
	value: T;
	next: StackNode<T> | undefined;
}

/**
 * a stack data structure (LIFO)
 *
 * @internal
 */
export class Stack<T> implements Iterable<T> {
	#head: StackNode<T> | undefined;
	#tail: StackNode<T> | undefined;
	#size: number = 0;

	/** size of the stack */
	get size(): number {
		return this.#size;
	}

	/** clear the stack */
	clear(): void {
		this.#head = undefined;
		this.#tail = undefined;
		this.#size = 0;
	}

	/**
	 * adds a value to the top of the stack
	 *
	 * @param value value to add
	 * @returns the stack instance
	 */
	push(value: T): this {
		const node: StackNode<T> = { value, next: this.#head };

		if (this.#head === undefined) {
			this.#tail = node;
		}

		this.#head = node;
		this.#size++;
		return this;
	}

	/**
	 * removes the top value from the stack
	 *
	 * @returns last added value, or undefined if empty
	 */
	pop(): T | undefined {
		const head = this.#head;
		if (head === undefined) {
			return;
		}

		this.#head = head.next;
		this.#size--;

		if (this.#head === undefined) {
			this.#tail = undefined;
		}

		return head.value;
	}

	/**
	 * gets the top value without removing it from the stack
	 *
	 * @returns last added value, or undefined if empty
	 */
	peek(): T | undefined {
		return this.#head?.value;
	}

	/**
	 * gets the bottom value without removing it from the stack
	 *
	 * @returns first added value, or undefined if empty
	 */
	peekBottom(): T | undefined {
		return this.#tail?.value;
	}

	/** iterates over the stack without draining */
	[Symbol.iterator](): Iterator<T, undefined, undefined> {
		let current = this.#head;

		return {
			next() {
				if (current === undefined) {
					return { done: true, value: undefined };
				}

				const value = current.value;
				current = current.next;

				return { done: false, value: value };
			},
		};
	}
}
