/**
 * MISRA C 2012 rules 9.2-9.5 initializer structure checker.
 * Ported from the Python `misra_9.py` addon module.
 * @module @deepseek-ai/dsh-yxspec-coding-skills/src/scripts/misra-9
 */

/** Minimal token contract used by the initializer checker. */
export interface Misra9Token extends Misra9Location {
  /** Token text. */
  str: string
  /** Next token in the token list. */
  next: Misra9Token | null | undefined
  /** Previous token in the token list. */
  previous: Misra9Token | null | undefined
  /** Matching bracket/parenthesis token. */
  link: Misra9Token | null | undefined
  /** AST parent token. */
  astParent: Misra9Token | null | undefined
  /** First AST operand. */
  astOperand1: Misra9Token | null | undefined
  /** Second AST operand. */
  astOperand2: Misra9Token | null | undefined
  /** Whether this token is a name. */
  isName: boolean
  /** Whether this token is an assignment operator. */
  isAssignmentOp: boolean
  /** Whether this token is a string literal. */
  isString: boolean
  /** Whether this token came from a split variable declaration `=`. */
  isSplittedVarDeclEq?: boolean
  /** Promoted type information, when available. */
  valueType: Misra9ValueType | null | undefined
  /** Variable information, when available. */
  variable: Misra9Variable | null | undefined
  /**
   * Return the known integer value of this token.
   * @returns the known integer value, or null when unknown.
   */
  getKnownIntValue(): number | null | undefined
}

/** Source location shared by tokens and diagnostics. */
export interface Misra9Location {
  /** Source file name. */
  readonly file: string | null | undefined
  /** One-based source line number. */
  readonly linenr: number
  /** One-based source column number. */
  readonly column: number
}

/** Minimal value type contract used by the initializer checker. */
export interface Misra9ValueType {
  /** Value type kind. */
  type: string | null | undefined
  /** Pointer indirection level. */
  pointer: number
  /** Scope of a record/enum type. */
  typeScope: Misra9Scope | null | undefined
}

/** Minimal scope contract used by the initializer checker. */
export interface Misra9Scope {
  /** Scope identifier. */
  Id: string | number | null | undefined
  /** Opening token of the scope. */
  bodyStart: Misra9Token | null | undefined
  /** Enclosing scope. */
  nestedIn: Misra9Scope | null | undefined
  /** Nested scopes. */
  nestedList: Misra9Scope[]
  /** Variables declared in this scope. */
  varlist: Misra9Variable[]
}

/** Minimal variable contract used by the initializer checker. */
export interface Misra9Variable {
  /** Whether the variable is an array. */
  isArray: boolean
  /** Whether the variable is a class/struct. */
  isClass: boolean
  /** Name token of the variable declaration. */
  nameToken: Misra9Token | null | undefined
  /** End token of the variable declaration. */
  typeEndToken: Misra9Token | null | undefined
  /** Start token of the variable declaration. */
  typeStartToken?: Misra9Token | null | undefined
}

/** Minimal configuration contract used by the initializer checker. */
export interface Misra9Data {
  /** Variables declared in the configuration. */
  variables: Misra9Variable[]
}

/** Reporting callback contract supplied by the rule driver. */
export interface Misra9Reporter {
  /**
   * Report a MISRA violation.
   * @param location - token where the violation occurs.
   * @param num1 - rule chapter number.
   * @param num2 - rule section number.
   */
  reportError(location: Misra9Location, num1: number, num2: number): void
}

/** Holds information about an array, struct or union's element definition. */
export class ElementDef {
  /** Element kind: `array`, `record` or `value`. */
  elementType: string
  /** Element name. */
  name: string
  /** Promoted value type. */
  valueType: Misra9ValueType | null | undefined
  /** Child element definitions. */
  children: ElementDef[]
  /** Array dimensions metadata. */
  dimensions: unknown
  /** Parent element definition. */
  parent: ElementDef | null
  /** Whether the element was initialized by a designator. */
  isDesignated: boolean
  /** Whether the element was initialized positionally. */
  isPositional: boolean
  /** Number of initializers applied to the element. */
  numInits: number
  /** Index of the current child. */
  childIndex: number
  /** Token that made the element flexible. */
  flexibleToken: Misra9Token | null
  /** Whether the element is a flexible array. */
  isFlexible: boolean
  /** Token of the first structural violation. */
  structureViolationToken: Misra9Token | null

  /**
   * Create an element definition.
   * @param elementType - `array`, `record` or `value`.
   * @param name - element name.
   * @param valueType - promoted value type.
   * @param dimensions - optional array dimensions metadata.
   */
  constructor(
    elementType: string,
    name: string | number,
    valueType: Misra9ValueType | null | undefined,
    dimensions: unknown = null,
  ) {
    this.elementType = elementType
    this.name = String(name)
    this.valueType = valueType
    this.children = []
    this.dimensions = dimensions
    this.parent = null

    this.isDesignated = false
    this.isPositional = false
    this.numInits = 0
    this.childIndex = -1

    this.flexibleToken = null
    this.isFlexible = false
    this.structureViolationToken = null
  }

  /** Whether the element is an array. */
  get isArray(): boolean {
    return this.elementType === 'array'
  }

  /** Whether the element is a record. */
  get isRecord(): boolean {
    return this.elementType === 'record'
  }

  /** Whether the element is a scalar value. */
  get isValue(): boolean {
    return this.elementType === 'value'
  }

  /**
   * Return the dotted path from the root element to this element.
   * @returns the long element name.
   */
  getLongName(): string {
    return this.parent ? this.parent.getLongName() + '.' + this.name : this.name
  }

  /**
   * Dump initialization state for debugging.
   * @returns the initialization state string.
   */
  getInitDump(): string {
    const parts: string[] = []
    if (this.isPositional) parts.push('P')
    if (this.isDesignated) parts.push('D')
    if (this.numInits === 0) parts.push('_')
    if (this.numInits > 1) parts.push(String(this.numInits))

    let dump = parts.join('')
    if (this.children.length > 0) {
      const childDumps = this.children.map(child => child.getInitDump())
      if (this.structureViolationToken !== null) dump += '!'
      dump += '{ ' + childDumps.join(', ') + ' }'
    }
    return dump
  }

  /**
   * Append a child element and link it to this element.
   * @param child - child element definition.
   */
  addChild(child: ElementDef): void {
    this.children.push(child)
    child.parent = this
  }

  /**
   * Advance the child cursor and return the next child.
   * @returns the next child, or null when none exists.
   */
  getNextChild(): ElementDef | null {
    this.childIndex += 1
    return this.getChildByIndex(this.childIndex)
  }

  /**
   * Return the child at the given index, materializing flexible children.
   * @param index - zero-based child index.
   * @returns the child element, or null when out of range.
   */
  getChildByIndex(index: number): ElementDef | null {
    if (this.isFlexible && this.flexibleToken !== null) {
      while (this.children.length <= index) {
        createChild(this, this.flexibleToken, this.children.length, null)
      }
    }
    return index >= 0 && index < this.children.length ? this.children[index] ?? null : null
  }

  /**
   * Find a child by name.
   * @param name - child name.
   * @returns the matching child, or null.
   */
  getChildByName(name: string): ElementDef | null {
    for (const child of this.children) {
      if (child.name === name) return child
    }
    return null
  }

  /**
   * Return the next value element relative to a root.
   * @param root - traversal root.
   * @returns the next value element, or null.
   */
  getNextValueElement(root: ElementDef | null): ElementDef | null {
    if (this === root) return null
    const parent = this.parent
    if (!parent) return null
    const index = parent.children.indexOf(this) + 1
    if (index < parent.children.length) {
      const next = parent.children[index]
      return next ? next.getFirstValueElement() : null
    }
    return parent.getNextValueElement(root)
  }

  /**
   * Return the first value element beneath this element.
   * @returns the first value element.
   */
  getFirstValueElement(): ElementDef {
    const first = this.getChildByIndex(0)
    if (!first) return this
    let current = first
    let nextChild = current.getChildByIndex(0)
    while (nextChild) {
      current = nextChild
      nextChild = current.getChildByIndex(0)
    }
    return current
  }

  /**
   * Return the last value element beneath this element.
   * @returns the last value element.
   */
  getLastValueElement(): ElementDef {
    const last = this.children[this.children.length - 1]
    if (!last) return this
    let current = last
    while (current.children.length > 0) {
      const child = current.children[current.children.length - 1]
      if (!child) break
      current = child
    }
    return current
  }

  /**
   * Return the direct child that contains a value element.
   * @param ed - value element.
   * @returns the containing child, or null.
   */
  getChildByValueElement(ed: ElementDef): ElementDef | null {
    let potentialChild: ElementDef | null = ed
    while (potentialChild && !this.children.includes(potentialChild)) {
      potentialChild = potentialChild.parent
    }
    return potentialChild ?? null
  }

  /**
   * Return the array nesting level of this element.
   * @returns the effective array level.
   */
  getEffectiveLevel(): number {
    if (this.parent && this.parent.elementType === 'array') {
      return this.parent.getEffectiveLevel() + 1
    }
    return 0
  }

  /**
   * Record that the element received an initializer.
   * @param designated - initialized through a designator.
   * @param positional - initialized positionally.
   */
  setInitialized(designated = false, positional = false): void {
    if (designated) this.isDesignated = true
    if (positional || !designated) this.isPositional = true
    this.numInits += 1
  }

  /** Mark every descendant as positionally initialized. */
  initializeChildren(): void {
    for (const child of this.children) {
      child.setInitialized(false, true)
      child.initializeChildren()
    }
  }

  /** Clear initialization flags recursively. */
  unset(): void {
    this.isDesignated = false
    this.isPositional = false
    for (const child of this.children) child.unset()
  }

  /**
   * Mark the first structural violation on this element or its dummy wrapper.
   * @param token - offending token.
   */
  markStuctureViolation(token: Misra9Token): void {
    if (this.name === '->') {
      const first = this.children[0]
      if (first) first.markStuctureViolation(token)
    } else if (!this.structureViolationToken) {
      this.structureViolationToken = token
    }
  }

  /**
   * Mark this element as a flexible array.
   * @param token - token that declared the flexible bound.
   */
  markAsFlexibleArray(token: Misra9Token): void {
    this.flexibleToken = token
    this.isFlexible = true
  }

  /** Point parent cursors at this element. */
  markAsCurrent(): void {
    if (this.parent) {
      if (this.name === '<-') {
        const first = this.children[0]
        if (first) this.parent.childIndex = this.parent.children.indexOf(first)
      } else {
        this.parent.childIndex = this.parent.children.indexOf(this)
      }
      this.parent.markAsCurrent()
    }
  }

  /**
   * Whether every leaf beneath this element was initialized.
   * @returns true when all children are set.
   */
  isAllChildrenSet(): boolean {
    const myself = this.children.length === 0 && (this.isDesignated || this.isPositional)
    const mychildren = this.children.length > 0 && this.children.every(child => child.isAllChildrenSet())
    return myself || mychildren
  }

  /**
   * Whether every direct child has any initialization flag.
   * @returns true when all children are set.
   */
  isAllSet(): boolean {
    return this.children.every(child => child.isPositional || child.isDesignated)
  }

  /**
   * Whether no direct child is positionally initialized.
   * @returns true when only designated initialization was used.
   */
  isOnlyDesignated(): boolean {
    return this.children.every(child => !child.isPositional)
  }

  /**
   * Check rule 9.2 compliance for this subtree.
   * @returns true when compliant.
   */
  isMisra92Compliant(): boolean {
    return this.structureViolationToken === null && this.children.every(child => child.isMisra92Compliant())
  }

  /**
   * Check rule 9.3 compliance for this subtree.
   * @returns true when compliant.
   */
  isMisra93Compliant(): boolean {
    if (this.elementType === 'array') {
      const result = this.isAllChildrenSet() ||
        ((this.isAllSet() || this.isOnlyDesignated()) &&
          this.children.every(child => !(child.isDesignated || child.isPositional) || child.isMisra93Compliant()))
      return result
    }
    if (this.elementType === 'record') {
      return this.children.every(child => child.isMisra93Compliant())
    }
    return true
  }

  /**
   * Check rule 9.4 compliance for this subtree.
   * @returns true when compliant.
   */
  isMisra94Compliant(): boolean {
    return this.numInits <= 1 && this.children.every(child => child.isMisra94Compliant())
  }

  /**
   * Check rule 9.5 compliance for this subtree.
   * @returns true when compliant.
   */
  isMisra95Compliant(): boolean {
    return !this.isFlexible || this.children.every(child => !child.isDesignated)
  }
}

/** Parses initializers and updates element definition statuses accordingly. */
export class InitializerParser {
  /** Current token. */
  token: Misra9Token | null
  /** Current root element. */
  root: ElementDef | null
  /** Current value element. */
  ed: ElementDef | null
  /** Stack of roots entered through designators. */
  rootStack: Array<[ElementDef, ElementDef]>

  /** Create an empty initializer parser. */
  constructor() {
    this.token = null
    this.root = null
    this.ed = null
    this.rootStack = []
  }

  /**
   * Return the current root without narrowing, since helpers may clear it.
   * @returns the root element, or null after unwinding past the dummy root.
   */
  private rootOrNull(): ElementDef | null {
    return this.root
  }

  /**
   * Parse one initializer expression.
   * @param root - root element definition.
   * @param token - root token of the initializer expression.
   */
  parseInitializer(root: ElementDef, token: Misra9Token | null): void {
    this.root = root
    this.token = token
    const dummyRoot = new ElementDef('array', '->', this.root.valueType)
    dummyRoot.children = [this.root]

    this.rootStack = []
    this.root = dummyRoot
    this.ed = this.root.getFirstValueElement()
    let isFirstElement = false
    let isDesignated = false

    while (this.token) {
      if (this.token.str === ',') {
        this.token = this.token.astOperand1 ?? null
        isFirstElement = false
      } else if (this.token.isAssignmentOp && !this.token.valueType) {
        this.popFromStackIfExitElement()

        this.ed = getElementByDesignator(this.root, this.token.astOperand1 ?? null)
        if (this.ed) {
          this.pushToRootStackAndMarkAsDesignated()
          this.ed = this.ed.getFirstValueElement()
        }

        this.token = this.token.astOperand2 ?? null
        isFirstElement = false
        isDesignated = true
      } else if (this.token.isString && this.ed && this.ed.isArray) {
        this.ed.setInitialized(isDesignated)
        const parent = this.token.astParent
        if (parent && this.token === parent.astOperand1 && parent.astOperand2) {
          this.token = parent.astOperand2
          this.ed.markAsCurrent()
          this.ed = this.rootOrNull()?.getNextChild() ?? null
        } else {
          this.unwindAndContinue()
        }
        continue
      } else if (this.token.str === '{') {
        const root = this.rootOrNull()
        let nextChild: ElementDef | null = root !== null ? root.getNextChild() : null

        if (nextChild) {
          if (nextChild.isArray || nextChild.isRecord) {
            nextChild.unset()
            nextChild.setInitialized(isDesignated)
            this.ed = nextChild.getFirstValueElement()
            isDesignated = false
          } else if (nextChild.valueType === null || nextChild.valueType === undefined) {
            // No type information available - unable to check structure - assume correct initialization
            nextChild.setInitialized(isDesignated)
            this.unwindAndContinue()
            continue
          } else if (this.token.astOperand1) {
            const currentRoot = this.rootOrNull()
            if (currentRoot !== null) {
              // Create dummy nextChild to represent excess levels in initializer
              const wrapper: ElementDef = new ElementDef('array', '<-', currentRoot.valueType)
              wrapper.parent = currentRoot
              wrapper.childIndex = 0
              wrapper.children = [nextChild]
              nextChild.parent = wrapper

              currentRoot.markStuctureViolation(this.token)

              // Fake dummy as nextChild (of current root)
              nextChild = wrapper
            }
          }
        }

        if (nextChild && this.token.astOperand1) {
          this.root = nextChild
          this.token = this.token.astOperand1
          isFirstElement = true
        } else {
          const currentRoot = this.rootOrNull()
          if (currentRoot) {
            // {}
            if (currentRoot.name === '<-') {
              currentRoot.parent?.markStuctureViolation(this.token)
            } else {
              currentRoot.markStuctureViolation(this.token)
            }
          }
          this.ed = null
          this.unwindAndContinue()
        }
      } else {
        if (this.ed && this.ed.isValue) {
          if (!isDesignated && this.rootStack.length > 0) {
            const top = this.rootStack[this.rootStack.length - 1]
            if (top && top[1] === this.root) top[0].markStuctureViolation(this.token)
          }
          if (isFirstElement && this.token.str === '0' && this.token.next?.str === '}') {
            // Zero initializer causes recursive initialization
            this.root.initializeChildren()
          } else if (this.token.isString && this.ed.valueType && this.ed.valueType.pointer > 0) {
            if (this.ed.valueType.pointer - this.ed.getEffectiveLevel() === 1) {
              if (this.ed.parent !== this.root) {
                this.root.markStuctureViolation(this.token)
              }
              this.ed.setInitialized(isDesignated)
            } else if (this.ed.valueType.pointer === this.ed.getEffectiveLevel()) {
              if ((this.root.name !== '->' && this.ed.parent?.parent !== this.root) ||
                (this.root.name === '->' && this.root.children[0] !== this.ed.parent)) {
                this.root.markStuctureViolation(this.token)
              } else {
                this.ed.parent?.setInitialized(isDesignated)
              }
              this.ed.parent?.initializeChildren()
            }
          } else {
            const currentRoot = this.rootOrNull()
            if (currentRoot !== null && this.ed.parent !== currentRoot) {
              // Check if token is correct value type for self.root.children[?]
              const child = currentRoot.getChildByValueElement(this.ed)
              if (this.token.valueType) {
                if (child === null || child.elementType !== 'record' || this.token.valueType.type !== 'record' ||
                  child.valueType?.typeScope !== this.token.valueType.typeScope) {
                  currentRoot.markStuctureViolation(this.token)
                }
              }
            }

            this.ed.setInitialized(isDesignated)
          }

          // Mark all elements up to root with positional or designated
          // (for complex designators, or missing structure)
          let parent = this.ed.parent
          while (parent && parent !== this.root) {
            parent.isDesignated = isDesignated && !parent.isPositional ? isDesignated : parent.isDesignated
            parent.isPositional = !isDesignated && !parent.isDesignated ? true : parent.isPositional
            parent = parent.parent
          }
          isDesignated = false

          if (this.token.isString && this.ed.parent?.isArray) {
            this.ed = this.ed.parent
          }
        }
        this.unwindAndContinue()
      }
    }
  }

  /** Push the current designated element's parent onto the root stack. */
  pushToRootStackAndMarkAsDesignated(): void {
    if (!this.ed) return
    const newRoot = this.ed.parent
    if (!newRoot) return
    if (newRoot !== this.root) {
      // Mark all elements up to self.root as designated
      let parent: ElementDef | null = newRoot
      while (parent && parent !== this.root) {
        parent.isDesignated = true
        parent = parent.parent
      }
      this.rootStack.push([this.root ?? newRoot, newRoot])
      newRoot.markAsCurrent()
    }
    newRoot.childIndex = newRoot.children.indexOf(this.ed) - 1
    this.root = newRoot
  }

  /** Pop the root stack when the current root exits its designator. */
  popFromStackIfExitElement(): void {
    const top = this.rootStack[this.rootStack.length - 1]
    if (this.rootStack.length > 0 && top && top[1] === this.root) {
      const old = this.rootStack.pop()?.[0]
      if (old) {
        old.markAsCurrent()
        this.root = old
      }
    }
  }

  /** Unwind the AST to the next comma-separated initializer. */
  unwindAndContinue(): void {
    while (this.token) {
      const parent = this.token.astParent
      if (parent && parent.astOperand1 === this.token && parent.astOperand2) {
        if (this.ed) {
          if (parent.astOperand2.str === '{' && this.ed.isDesignated) {
            this.popFromStackIfExitElement()
          } else {
            this.ed.markAsCurrent()
            this.ed = this.ed.getNextValueElement(this.root)
          }
        }
        this.token = parent.astOperand2
        break
      }

      this.token = parent ?? null
      if (this.token && this.token.str === '{') {
        if (this.root) {
          this.ed = this.root.getLastValueElement()
          this.ed.markAsCurrent()

          // Cleanup if root is dummy node representing excess levels in initializer
          if (this.root.name === '<-') {
            const first = this.root.children[0]
            if (first) first.parent = this.root.parent
          }

          this.root = this.root.parent
        }
      }

      if (this.token === null || this.token.astParent === null || this.token.astParent === undefined) {
        this.token = null
        break
      }
    }
  }
}

/**
 * Run one MISRA rule 9.x initializer check over a configuration.
 * @param reporter - object exposing `reportError`.
 * @param data - configuration data with variable list.
 * @param rule - rule number in hundreds form (902, 903, 904, or 905).
 * @param rawTokens - optional raw token list used for flexible array detection.
 */
export function misra_9_x(
  reporter: Misra9Reporter,
  data: Misra9Data,
  rule: number,
  rawTokens: readonly Misra9Token[] | null = null,
): void {
  const parser = new InitializerParser()

  for (const variable of data.variables) {
    if (variable.nameToken === null || variable.nameToken === undefined) continue

    let nameToken = variable.nameToken

    // Check if declaration and initialization is
    // split into two separate statements in ast.
    if (nameToken.next && nameToken.next.isSplittedVarDeclEq) {
      const nextNext = nameToken.next.next
      if (!nextNext) continue
      nameToken = nextNext
    }

    // Find declarations with initializer assignment
    let eq: Misra9Token = nameToken
    while (!eq.isAssignmentOp && eq.astParent) {
      eq = eq.astParent
    }

    // We are only looking for initializers
    if (!eq.isAssignmentOp || !eq.astOperand2 || eq.astOperand2.isName) continue

    if (variable.isArray || variable.isClass) {
      const ed = getElementDef(nameToken, rawTokens)
      // No need to check non-arrays if valueType is missing,
      // since we can't say anything useful about the structure
      // without it.
      if ((ed.valueType === null || ed.valueType === undefined) && !variable.isArray) continue
      parser.parseInitializer(ed, eq.astOperand2)
      if (rule === 902 && !ed.isMisra92Compliant()) {
        reporter.reportError(nameToken, 9, 2)
      }
      if (rule === 903 && !ed.isMisra93Compliant()) {
        // Do not check when variable is pointer type
        let typeToken: Misra9Token | null = variable.nameToken
        while (typeToken && typeToken.isName) {
          typeToken = typeToken.previous ?? null
        }
        if (typeToken && typeToken.str === '*') continue

        reporter.reportError(nameToken, 9, 3)
      }
      if (rule === 904 && !ed.isMisra94Compliant()) {
        reporter.reportError(nameToken, 9, 4)
      }
      if (rule === 905 && !ed.isMisra95Compliant()) {
        reporter.reportError(nameToken, 9, 5)
      }
    }
  }
}

/**
 * Build an element definition tree for one variable declaration.
 * @param nameToken - variable name token.
 * @param rawTokens - optional raw token list.
 * @returns the root element definition.
 */
export function getElementDef(
  nameToken: Misra9Token,
  rawTokens: readonly Misra9Token[] | null = null,
): ElementDef {
  const variable = nameToken.variable
  if (variable?.isArray) {
    const ed = new ElementDef('array', nameToken.str, nameToken.valueType)
    createArrayChildrenDefs(ed, nameToken.astParent ?? null, variable, rawTokens)
    return ed
  }
  if (variable?.isClass) {
    const ed = new ElementDef('record', nameToken.str, nameToken.valueType)
    createRecordChildrenDefs(ed, variable)
    return ed
  }
  return new ElementDef('value', nameToken.str, nameToken.valueType)
}

/**
 * Populate array element definitions from the declaration AST.
 * @param ed - array element definition.
 * @param token - declaration token.
 * @param variable - declared variable.
 * @param rawTokens - optional raw token list.
 */
export function createArrayChildrenDefs(
  ed: ElementDef,
  token: Misra9Token | null,
  variable: Misra9Variable | null,
  rawTokens: readonly Misra9Token[] | null = null,
): void {
  if (token && token.str === '[') {
    if (rawTokens !== null) {
      const foundToken = rawTokens.find(rawToken =>
        rawToken.file === token.file &&
        rawToken.linenr === token.linenr &&
        rawToken.column === token.column) ?? null

      if (foundToken && foundToken.next && foundToken.next.str === ']') {
        ed.markAsFlexibleArray(token)
      }
    }

    const bound = token.astOperand2
    const knownValue = bound ? bound.getKnownIntValue() : null
    if (bound && knownValue !== null && knownValue !== undefined) {
      for (let i = 0; i < knownValue; i += 1) {
        createChild(ed, token, i, variable)
      }
    } else {
      ed.markAsFlexibleArray(token)
    }
  }
}

/**
 * Create and attach one child element definition.
 * @param ed - parent element definition.
 * @param token - declaration token.
 * @param name - child name.
 * @param variable - declared variable.
 */
export function createChild(
  ed: ElementDef,
  token: Misra9Token | null,
  name: number | string,
  variable: Misra9Variable | null,
): void {
  let child: ElementDef
  if (token?.astParent && token.astParent.str === '[') {
    child = new ElementDef('array', name, ed.valueType)
    createArrayChildrenDefs(child, token.astParent, variable)
  } else if (ed.valueType && ed.valueType.type === 'record') {
    child = new ElementDef('record', name, ed.valueType)
    createRecordChildrenDefs(child, variable)
  } else {
    child = new ElementDef('value', name, ed.valueType)
  }
  ed.addChild(child)
}

/**
 * Populate record element definitions from its type scope.
 * @param ed - record element definition.
 * @param variable - declared variable.
 */
export function createRecordChildrenDefs(ed: ElementDef, variable: Misra9Variable | null): void {
  const valueType = ed.valueType
  if (!valueType || !valueType.typeScope) return
  if (variable === null) return
  let typeToken = variable.typeEndToken
  while (typeToken && typeToken.isName) {
    typeToken = typeToken.previous ?? null
  }
  if (typeToken && typeToken.str === '*') {
    if (!variable.nameToken) return
    // Python names this child with the token repr, which never matches a C identifier.
    const child = new ElementDef('pointer', 'Token:' + variable.nameToken.str, variable.nameToken.valueType)
    ed.addChild(child)
    return
  }
  const childDict = new Map<Misra9Token, ElementDef>()
  for (const scopeVariable of valueType.typeScope.varlist) {
    if (scopeVariable === variable) continue
    if (!scopeVariable.nameToken) continue
    const child = getElementDef(scopeVariable.nameToken)
    childDict.set(scopeVariable.nameToken, child)
  }
  for (const nested of valueType.typeScope.nestedList) {
    let varscope = false
    if (nested.nestedIn === valueType.typeScope) {
      for (const scopeVariable of valueType.typeScope.varlist) {
        if (scopeVariable.nameToken && scopeVariable.nameToken.valueType &&
          scopeVariable.nameToken.valueType.typeScope === nested) {
          varscope = true
          break
        }
      }
      if (!varscope) {
        const ed1 = new ElementDef('record', nested.Id ?? '', valueType)
        for (const scopeVariable of nested.varlist) {
          if (!scopeVariable.nameToken) continue
          const child = getElementDef(scopeVariable.nameToken)
          ed1.addChild(child)
        }
        if (nested.bodyStart) childDict.set(nested.bodyStart, ed1)
      }
    }
  }
  const sortedKeys = [...childDict.keys()].sort((left, right) => {
    const leftFile = left.file ?? ''
    const rightFile = right.file ?? ''
    if (leftFile < rightFile) return -1
    if (leftFile > rightFile) return 1
    if (left.linenr !== right.linenr) return left.linenr - right.linenr
    return left.column - right.column
  })
  for (const key of sortedKeys) {
    const child = childDict.get(key)
    if (child) ed.addChild(child)
  }
}

/**
 * Resolve a designator expression to an element definition.
 * @param ed - current element definition.
 * @param token - designator token.
 * @returns the designated element, or null.
 */
export function getElementByDesignator(ed: ElementDef | null, token: Misra9Token | null): ElementDef | null {
  if (!token || (token.str !== '.' && token.str !== '[')) return null

  while (token && (token.str === '.' || token.str === '[')) {
    token = token.astOperand1 ?? null
  }

  let current = ed
  while (current && token && !token.isAssignmentOp) {
    token = token.astParent ?? null
    if (!token) break

    if (token.str === '[') {
      if (!current.isArray) {
        current.markStuctureViolation(token)
      }

      let chIndex: number | null = -1
      if (token.astOperand2 !== null && token.astOperand2 !== undefined) {
        chIndex = token.astOperand2.getKnownIntValue() ?? null
      } else if (token.astOperand1 !== null && token.astOperand1 !== undefined) {
        chIndex = token.astOperand1.getKnownIntValue() ?? null
      }

      current = chIndex !== null ? current.getChildByIndex(chIndex) : null
    } else if (token.str === '.') {
      if (!current.isRecord) {
        current.markStuctureViolation(token)
      }

      let name = ''
      if (token.astOperand2 !== null && token.astOperand2 !== undefined) {
        name = token.astOperand2.str
      } else if (token.astOperand1 !== null && token.astOperand1 !== undefined) {
        name = token.astOperand1.str
      }

      current = current.getChildByName(name)
    }
  }

  return current
}
