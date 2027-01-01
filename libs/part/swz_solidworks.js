export class Assembly {
    static __wrap(ptr) {
        const obj = Object.create(Assembly.prototype);
        obj.__wbg_ptr = ptr;
        AssemblyFinalization.register(obj, obj.__wbg_ptr, obj);
        return obj;
    }
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        AssemblyFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_assembly_free(ptr, 0);
    }
    /**
     * @returns {AssemblyLight[] | undefined}
     */
    get lights() {
        const ret = wasm.assembly_lights(this.__wbg_ptr);
        let v1;
        if (ret[0] !== 0) {
            v1 = getArrayJsValueFromWasm0(ret[0], ret[1]).slice();
            wasm.__wbindgen_free(ret[0], ret[1] * 4, 4);
        }
        return v1;
    }
    /**
     * @returns {Instance | undefined}
     */
    next_instance() {
        const ret = wasm.assembly_next_instance(this.__wbg_ptr);
        return ret === 0 ? undefined : Instance.__wrap(ret);
    }
    /**
     * @param {number} index
     * @returns {PartMesh | undefined}
     */
    take_mesh(index) {
        const ret = wasm.assembly_take_mesh(this.__wbg_ptr, index);
        return ret === 0 ? undefined : PartMesh.__wrap(ret);
    }
}
if (Symbol.dispose) Assembly.prototype[Symbol.dispose] = Assembly.prototype.free;

export class AssemblyLight {
    static __wrap(ptr) {
        const obj = Object.create(AssemblyLight.prototype);
        obj.__wbg_ptr = ptr;
        AssemblyLightFinalization.register(obj, obj.__wbg_ptr, obj);
        return obj;
    }
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        AssemblyLightFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_assemblylight_free(ptr, 0);
    }
    /**
     * @returns {number}
     */
    get ambient() {
        const ret = wasm.__wbg_get_assemblylight_ambient(this.__wbg_ptr);
        return ret;
    }
    /**
     * @returns {number}
     */
    get angle() {
        const ret = wasm.__wbg_get_assemblylight_angle(this.__wbg_ptr);
        return ret;
    }
    /**
     * @returns {number}
     */
    get color() {
        const ret = wasm.__wbg_get_assemblylight_color(this.__wbg_ptr);
        return ret >>> 0;
    }
    /**
     * @returns {number}
     */
    get diffuse() {
        const ret = wasm.__wbg_get_assemblylight_diffuse(this.__wbg_ptr);
        return ret;
    }
    /**
     * @returns {boolean}
     */
    get fixed() {
        const ret = wasm.__wbg_get_assemblylight_fixed(this.__wbg_ptr);
        return ret !== 0;
    }
    /**
     * @returns {string}
     */
    get kind() {
        let deferred1_0;
        let deferred1_1;
        try {
            const ret = wasm.__wbg_get_assemblylight_kind(this.__wbg_ptr);
            deferred1_0 = ret[0];
            deferred1_1 = ret[1];
            return getStringFromWasm0(ret[0], ret[1]);
        } finally {
            wasm.__wbindgen_free(deferred1_0, deferred1_1, 1);
        }
    }
    /**
     * @returns {Float64Array}
     */
    get position() {
        const ret = wasm.__wbg_get_assemblylight_position(this.__wbg_ptr);
        var v1 = getArrayF64FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 8, 8);
        return v1;
    }
    /**
     * @returns {Float64Array}
     */
    get target() {
        const ret = wasm.__wbg_get_assemblylight_target(this.__wbg_ptr);
        var v1 = getArrayF64FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 8, 8);
        return v1;
    }
    /**
     * @param {number} arg0
     */
    set ambient(arg0) {
        wasm.__wbg_set_assemblylight_ambient(this.__wbg_ptr, arg0);
    }
    /**
     * @param {number} arg0
     */
    set angle(arg0) {
        wasm.__wbg_set_assemblylight_angle(this.__wbg_ptr, arg0);
    }
    /**
     * @param {number} arg0
     */
    set color(arg0) {
        wasm.__wbg_set_assemblylight_color(this.__wbg_ptr, arg0);
    }
    /**
     * @param {number} arg0
     */
    set diffuse(arg0) {
        wasm.__wbg_set_assemblylight_diffuse(this.__wbg_ptr, arg0);
    }
    /**
     * @param {boolean} arg0
     */
    set fixed(arg0) {
        wasm.__wbg_set_assemblylight_fixed(this.__wbg_ptr, arg0);
    }
    /**
     * @param {string} arg0
     */
    set kind(arg0) {
        const ptr0 = passStringToWasm0(arg0, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        wasm.__wbg_set_assemblylight_kind(this.__wbg_ptr, ptr0, len0);
    }
    /**
     * @param {Float64Array} arg0
     */
    set position(arg0) {
        const ptr0 = passArrayF64ToWasm0(arg0, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        wasm.__wbg_set_assemblylight_position(this.__wbg_ptr, ptr0, len0);
    }
    /**
     * @param {Float64Array} arg0
     */
    set target(arg0) {
        const ptr0 = passArrayF64ToWasm0(arg0, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        wasm.__wbg_set_assemblylight_target(this.__wbg_ptr, ptr0, len0);
    }
}
if (Symbol.dispose) AssemblyLight.prototype[Symbol.dispose] = AssemblyLight.prototype.free;

export class FileSource {
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        FileSourceFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_filesource_free(ptr, 0);
    }
    /**
     * @param {Uint8Array} data
     * @param {ViewKey} key
     * @param {Uint8Array} grant
     */
    constructor(data, key, grant) {
        _assertClass(key, ViewKey);
        var ptr0 = key.__destroy_into_raw();
        const ptr1 = passArray8ToWasm0(grant, wasm.__wbindgen_malloc);
        const len1 = WASM_VECTOR_LEN;
        const ret = wasm.filesource_open(data, ptr0, ptr1, len1);
        if (ret[2]) {
            throw takeFromExternrefTable0(ret[1]);
        }
        this.__wbg_ptr = ret[0];
        FileSourceFinalization.register(this, this.__wbg_ptr, this);
        return this;
    }
}
if (Symbol.dispose) FileSource.prototype[Symbol.dispose] = FileSource.prototype.free;

export class Instance {
    static __wrap(ptr) {
        const obj = Object.create(Instance.prototype);
        obj.__wbg_ptr = ptr;
        InstanceFinalization.register(obj, obj.__wbg_ptr, obj);
        return obj;
    }
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        InstanceFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_instance_free(ptr, 0);
    }
    /**
     * @returns {string}
     */
    get file() {
        let deferred1_0;
        let deferred1_1;
        try {
            const ret = wasm.__wbg_get_instance_file(this.__wbg_ptr);
            deferred1_0 = ret[0];
            deferred1_1 = ret[1];
            return getStringFromWasm0(ret[0], ret[1]);
        } finally {
            wasm.__wbindgen_free(deferred1_0, deferred1_1, 1);
        }
    }
    /**
     * @returns {Float64Array}
     */
    get matrix() {
        const ret = wasm.__wbg_get_instance_matrix(this.__wbg_ptr);
        var v1 = getArrayF64FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 8, 8);
        return v1;
    }
    /**
     * @returns {number | undefined}
     */
    get mesh() {
        const ret = wasm.__wbg_get_instance_mesh(this.__wbg_ptr);
        return ret === Number.MAX_SAFE_INTEGER ? undefined : ret;
    }
    /**
     * @returns {string}
     */
    get name() {
        let deferred1_0;
        let deferred1_1;
        try {
            const ret = wasm.__wbg_get_instance_name(this.__wbg_ptr);
            deferred1_0 = ret[0];
            deferred1_1 = ret[1];
            return getStringFromWasm0(ret[0], ret[1]);
        } finally {
            wasm.__wbindgen_free(deferred1_0, deferred1_1, 1);
        }
    }
    /**
     * @param {string} arg0
     */
    set file(arg0) {
        const ptr0 = passStringToWasm0(arg0, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        wasm.__wbg_set_instance_file(this.__wbg_ptr, ptr0, len0);
    }
    /**
     * @param {Float64Array} arg0
     */
    set matrix(arg0) {
        const ptr0 = passArrayF64ToWasm0(arg0, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        wasm.__wbg_set_instance_matrix(this.__wbg_ptr, ptr0, len0);
    }
    /**
     * @param {number | null} [arg0]
     */
    set mesh(arg0) {
        wasm.__wbg_set_instance_mesh(this.__wbg_ptr, isLikeNone(arg0) ? Number.MAX_SAFE_INTEGER : (arg0) >>> 0);
    }
    /**
     * @param {string} arg0
     */
    set name(arg0) {
        const ptr0 = passStringToWasm0(arg0, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        wasm.__wbg_set_instance_name(this.__wbg_ptr, ptr0, len0);
    }
}
if (Symbol.dispose) Instance.prototype[Symbol.dispose] = Instance.prototype.free;

export class PartImage {
    static __wrap(ptr) {
        const obj = Object.create(PartImage.prototype);
        obj.__wbg_ptr = ptr;
        PartImageFinalization.register(obj, obj.__wbg_ptr, obj);
        return obj;
    }
    static __unwrap(jsValue) {
        if (!(jsValue instanceof PartImage)) {
            return 0;
        }
        return jsValue.__destroy_into_raw();
    }
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        PartImageFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_partimage_free(ptr, 0);
    }
    /**
     * @returns {Uint8Array}
     */
    get bytes() {
        const ret = wasm.__wbg_get_partimage_bytes(this.__wbg_ptr);
        var v1 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
        return v1;
    }
    /**
     * 每段依次为三角形起止（右开）、首顶点和首个 UV 对序号。
     * @returns {Uint32Array}
     */
    get ranges() {
        const ret = wasm.__wbg_get_partimage_ranges(this.__wbg_ptr);
        var v1 = getArrayU32FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 4, 4);
        return v1;
    }
    /**
     * 屏幕中心为原点的左、上、右、下坐标，以视口短边为单位。实体纹理为空。
     * @returns {Float32Array}
     */
    get screen_rect() {
        const ret = wasm.__wbg_get_partimage_screen_rect(this.__wbg_ptr);
        var v1 = getArrayF32FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 4, 4);
        return v1;
    }
    /**
     * @returns {Float32Array}
     */
    get uv() {
        const ret = wasm.__wbg_get_partimage_uv(this.__wbg_ptr);
        var v1 = getArrayF32FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 4, 4);
        return v1;
    }
    /**
     * @param {Uint8Array} arg0
     */
    set bytes(arg0) {
        const ptr0 = passArray8ToWasm0(arg0, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        wasm.__wbg_set_partimage_bytes(this.__wbg_ptr, ptr0, len0);
    }
    /**
     * 每段依次为三角形起止（右开）、首顶点和首个 UV 对序号。
     * @param {Uint32Array} arg0
     */
    set ranges(arg0) {
        const ptr0 = passArray32ToWasm0(arg0, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        wasm.__wbg_set_partimage_ranges(this.__wbg_ptr, ptr0, len0);
    }
    /**
     * 屏幕中心为原点的左、上、右、下坐标，以视口短边为单位。实体纹理为空。
     * @param {Float32Array} arg0
     */
    set screen_rect(arg0) {
        const ptr0 = passArrayF32ToWasm0(arg0, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        wasm.__wbg_set_partimage_screen_rect(this.__wbg_ptr, ptr0, len0);
    }
    /**
     * @param {Float32Array} arg0
     */
    set uv(arg0) {
        const ptr0 = passArrayF32ToWasm0(arg0, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        wasm.__wbg_set_partimage_uv(this.__wbg_ptr, ptr0, len0);
    }
}
if (Symbol.dispose) PartImage.prototype[Symbol.dispose] = PartImage.prototype.free;

export class PartLabel {
    static __wrap(ptr) {
        const obj = Object.create(PartLabel.prototype);
        obj.__wbg_ptr = ptr;
        PartLabelFinalization.register(obj, obj.__wbg_ptr, obj);
        return obj;
    }
    static __unwrap(jsValue) {
        if (!(jsValue instanceof PartLabel)) {
            return 0;
        }
        return jsValue.__destroy_into_raw();
    }
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        PartLabelFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_partlabel_free(ptr, 0);
    }
    /**
     * 扩展基准轴组中的名称，区别于平面名称和带独立坐标的尺寸。
     * @returns {boolean}
     */
    get axis_name() {
        const ret = wasm.__wbg_get_partlabel_axis_name(this.__wbg_ptr);
        return ret !== 0;
    }
    /**
     * 保存视图缩小时，字形放大而文字原点相对基线的距离保持不变。
     * @returns {number}
     */
    get baseline() {
        const ret = wasm.__wbg_get_partlabel_baseline(this.__wbg_ptr);
        return ret;
    }
    /**
     * @returns {boolean}
     */
    get bold() {
        const ret = wasm.__wbg_get_partlabel_bold(this.__wbg_ptr);
        return ret !== 0;
    }
    /**
     * @returns {number}
     */
    get color() {
        const ret = wasm.__wbg_get_partlabel_color(this.__wbg_ptr);
        return ret >>> 0;
    }
    /**
     * @returns {string}
     */
    get font() {
        let deferred1_0;
        let deferred1_1;
        try {
            const ret = wasm.__wbg_get_partlabel_font(this.__wbg_ptr);
            deferred1_0 = ret[0];
            deferred1_1 = ret[1];
            return getStringFromWasm0(ret[0], ret[1]);
        } finally {
            wasm.__wbindgen_free(deferred1_0, deferred1_1, 1);
        }
    }
    /**
     * 左下角、整行宽度向量、字高向量，均为文档坐标中的三个分量。
     * @returns {Float32Array}
     */
    get frame() {
        const ret = wasm.__wbg_get_partlabel_frame(this.__wbg_ptr);
        var v1 = getArrayF32FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 4, 4);
        return v1;
    }
    /**
     * 使用字体自然字距，适用于无逐字宽度的基准面和仅用字宽定位的扩展标注。
     * @returns {boolean}
     */
    get natural_width() {
        const ret = wasm.__wbg_get_partlabel_natural_width(this.__wbg_ptr);
        return ret !== 0;
    }
    /**
     * 尺寸锚点的法向决定近侧视时文字的显隐，独立于标注视图和排版轴。
     * @returns {Float32Array}
     */
    get pivot_normal() {
        const ret = wasm.__wbg_get_partlabel_pivot_normal(this.__wbg_ptr);
        var v1 = getArrayF32FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 4, 4);
        return v1;
    }
    /**
     * 背向观察时文字围绕此尺寸锚点翻转。普通标签为空。
     * @returns {Float32Array}
     */
    get pivot() {
        const ret = wasm.__wbg_get_partlabel_pivot(this.__wbg_ptr);
        var v1 = getArrayF32FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 4, 4);
        return v1;
    }
    /**
     * 带保存视图的扩展基准面名称。尺寸、注释、表格及旧版名称不使用该排版。
     * @returns {boolean}
     */
    get plane_name() {
        const ret = wasm.__wbg_get_partlabel_plane_name(this.__wbg_ptr);
        return ret !== 0;
    }
    /**
     * @returns {boolean}
     */
    get table() {
        const ret = wasm.__wbg_get_partlabel_table(this.__wbg_ptr);
        return ret !== 0;
    }
    /**
     * @returns {string}
     */
    get text() {
        let deferred1_0;
        let deferred1_1;
        try {
            const ret = wasm.__wbg_get_partlabel_text(this.__wbg_ptr);
            deferred1_0 = ret[0];
            deferred1_1 = ret[1];
            return getStringFromWasm0(ret[0], ret[1]);
        } finally {
            wasm.__wbindgen_free(deferred1_0, deferred1_1, 1);
        }
    }
    /**
     * 无引线注释保存视图的屏幕右向、上向。附着于几何的标注为空。
     * @returns {Float32Array}
     */
    get view_axes() {
        const ret = wasm.__wbg_get_partlabel_view_axes(this.__wbg_ptr);
        var v1 = getArrayF32FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 4, 4);
        return v1;
    }
    /**
     * 尺寸关联标注视图的文档法向，未指定视图时为空。
     * @returns {Float32Array}
     */
    get view_normal() {
        const ret = wasm.__wbg_get_partlabel_view_normal(this.__wbg_ptr);
        var v1 = getArrayF32FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 4, 4);
        return v1;
    }
    /**
     * 扩展基准轴组中的名称，区别于平面名称和带独立坐标的尺寸。
     * @param {boolean} arg0
     */
    set axis_name(arg0) {
        wasm.__wbg_set_partlabel_axis_name(this.__wbg_ptr, arg0);
    }
    /**
     * 保存视图缩小时，字形放大而文字原点相对基线的距离保持不变。
     * @param {number} arg0
     */
    set baseline(arg0) {
        wasm.__wbg_set_partlabel_baseline(this.__wbg_ptr, arg0);
    }
    /**
     * @param {boolean} arg0
     */
    set bold(arg0) {
        wasm.__wbg_set_partlabel_bold(this.__wbg_ptr, arg0);
    }
    /**
     * @param {number} arg0
     */
    set color(arg0) {
        wasm.__wbg_set_partlabel_color(this.__wbg_ptr, arg0);
    }
    /**
     * @param {string} arg0
     */
    set font(arg0) {
        const ptr0 = passStringToWasm0(arg0, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        wasm.__wbg_set_partlabel_font(this.__wbg_ptr, ptr0, len0);
    }
    /**
     * 左下角、整行宽度向量、字高向量，均为文档坐标中的三个分量。
     * @param {Float32Array} arg0
     */
    set frame(arg0) {
        const ptr0 = passArrayF32ToWasm0(arg0, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        wasm.__wbg_set_partlabel_frame(this.__wbg_ptr, ptr0, len0);
    }
    /**
     * 使用字体自然字距，适用于无逐字宽度的基准面和仅用字宽定位的扩展标注。
     * @param {boolean} arg0
     */
    set natural_width(arg0) {
        wasm.__wbg_set_partlabel_natural_width(this.__wbg_ptr, arg0);
    }
    /**
     * 尺寸锚点的法向决定近侧视时文字的显隐，独立于标注视图和排版轴。
     * @param {Float32Array} arg0
     */
    set pivot_normal(arg0) {
        const ptr0 = passArrayF32ToWasm0(arg0, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        wasm.__wbg_set_partlabel_pivot_normal(this.__wbg_ptr, ptr0, len0);
    }
    /**
     * 背向观察时文字围绕此尺寸锚点翻转。普通标签为空。
     * @param {Float32Array} arg0
     */
    set pivot(arg0) {
        const ptr0 = passArrayF32ToWasm0(arg0, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        wasm.__wbg_set_partlabel_pivot(this.__wbg_ptr, ptr0, len0);
    }
    /**
     * 带保存视图的扩展基准面名称。尺寸、注释、表格及旧版名称不使用该排版。
     * @param {boolean} arg0
     */
    set plane_name(arg0) {
        wasm.__wbg_set_partlabel_plane_name(this.__wbg_ptr, arg0);
    }
    /**
     * @param {boolean} arg0
     */
    set table(arg0) {
        wasm.__wbg_set_partlabel_table(this.__wbg_ptr, arg0);
    }
    /**
     * @param {string} arg0
     */
    set text(arg0) {
        const ptr0 = passStringToWasm0(arg0, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        wasm.__wbg_set_partlabel_text(this.__wbg_ptr, ptr0, len0);
    }
    /**
     * 无引线注释保存视图的屏幕右向、上向。附着于几何的标注为空。
     * @param {Float32Array} arg0
     */
    set view_axes(arg0) {
        const ptr0 = passArrayF32ToWasm0(arg0, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        wasm.__wbg_set_partlabel_view_axes(this.__wbg_ptr, ptr0, len0);
    }
    /**
     * 尺寸关联标注视图的文档法向，未指定视图时为空。
     * @param {Float32Array} arg0
     */
    set view_normal(arg0) {
        const ptr0 = passArrayF32ToWasm0(arg0, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        wasm.__wbg_set_partlabel_view_normal(this.__wbg_ptr, ptr0, len0);
    }
}
if (Symbol.dispose) PartLabel.prototype[Symbol.dispose] = PartLabel.prototype.free;

export class PartMesh {
    static __wrap(ptr) {
        const obj = Object.create(PartMesh.prototype);
        obj.__wbg_ptr = ptr;
        PartMeshFinalization.register(obj, obj.__wbg_ptr, obj);
        return obj;
    }
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        PartMeshFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_partmesh_free(ptr, 0);
    }
    /**
     * 连续同色三角形闭区间 [first0, last0, first1, last1, ...]，对应 Online3DViewer brep_faces。
     * @returns {Uint32Array}
     */
    get color_ranges() {
        const ret = wasm.__wbg_get_partmesh_color_ranges(this.__wbg_ptr);
        var v1 = getArrayU32FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 4, 4);
        return v1;
    }
    /**
     * 与 color_ranges 一一对应的 RGBA 浮点颜色 [r, g, b, a, ...]，分量范围 0.0..=1.0。
     * @returns {Float32Array}
     */
    get color_values() {
        const ret = wasm.__wbg_get_partmesh_color_values(this.__wbg_ptr);
        var v1 = getArrayF32FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 4, 4);
        return v1;
    }
    /**
     * 零件显示状态附加的不透明度（0 到 1），不改写面本身的材质。
     * @returns {number | undefined}
     */
    get display_opacity() {
        const ret = wasm.__wbg_get_partmesh_display_opacity(this.__wbg_ptr);
        return ret === Number.MAX_SAFE_INTEGER ? undefined : ret;
    }
    /**
     * @returns {PartImage[]}
     */
    get images() {
        const ret = wasm.__wbg_get_partmesh_images(this.__wbg_ptr);
        var v1 = getArrayJsValueFromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 4, 4);
        return v1;
    }
    /**
     * @returns {Uint32Array}
     */
    get indices() {
        const ret = wasm.__wbg_get_partmesh_indices(this.__wbg_ptr);
        var v1 = getArrayU32FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 4, 4);
        return v1;
    }
    /**
     * @returns {PartLabel[]}
     */
    get labels() {
        const ret = wasm.__wbg_get_partmesh_labels(this.__wbg_ptr);
        var v1 = getArrayJsValueFromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 4, 4);
        return v1;
    }
    /**
     * 独立零件的显示灯表。缺失或不完整时保留查看器默认照明，空表表示所有灯都已关闭。
     * @returns {AssemblyLight[] | undefined}
     */
    get lights() {
        const ret = wasm.__wbg_get_partmesh_lights(this.__wbg_ptr);
        let v1;
        if (ret[0] !== 0) {
            v1 = getArrayJsValueFromWasm0(ret[0], ret[1]).slice();
            wasm.__wbindgen_free(ret[0], ret[1] * 4, 4);
        }
        return v1;
    }
    /**
     * 每条曲线的 COLORREF，未指定线色时沿用查看器默认线材质。
     * @returns {Uint32Array}
     */
    get line_colors() {
        const ret = wasm.__wbg_get_partmesh_line_colors(this.__wbg_ptr);
        var v1 = getArrayU32FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 4, 4);
        return v1;
    }
    /**
     * 每条折线结束顶点下标（右开）。
     * @returns {Uint32Array}
     */
    get line_ends() {
        const ret = wasm.__wbg_get_partmesh_line_ends(this.__wbg_ptr);
        var v1 = getArrayU32FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 4, 4);
        return v1;
    }
    /**
     * 每条尺寸线的标注平面单位法向量，普通草图用零向量，没有标注时整表为空。
     * @returns {Float32Array}
     */
    get line_normals() {
        const ret = wasm.__wbg_get_partmesh_line_normals(this.__wbg_ptr);
        var v1 = getArrayF32FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 4, 4);
        return v1;
    }
    /**
     * 直径符号每笔的尺寸锚点（毫米）、横轴和法向，普通线为零，省略末尾连续零。
     * @returns {Float32Array}
     */
    get line_pivots() {
        const ret = wasm.__wbg_get_partmesh_line_pivots(this.__wbg_ptr);
        var v1 = getArrayF32FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 4, 4);
        return v1;
    }
    /**
     * 曲线可与三角面共存，首条折线从独立的顶点区间开始。
     * @returns {number}
     */
    get line_start() {
        const ret = wasm.__wbg_get_partmesh_line_start(this.__wbg_ptr);
        return ret >>> 0;
    }
    /**
     * 显示列表中的图元样式，0 为实线，1 为长短交替中心线，2 为实心三角形，3、4 为表格首线和续线，5 至 7 为黑白、黄、绿单点质心标记，8 为基准轴长点划线，9 至 16 为 2 至 9 像素宽的实线。
     * @returns {Uint8Array}
     */
    get line_styles() {
        const ret = wasm.__wbg_get_partmesh_line_styles(this.__wbg_ptr);
        var v1 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
        return v1;
    }
    /**
     * @returns {Float32Array}
     */
    get normals() {
        const ret = wasm.__wbg_get_partmesh_normals(this.__wbg_ptr);
        var v1 = getArrayF32FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 4, 4);
        return v1;
    }
    /**
     * @returns {Float32Array}
     */
    get positions() {
        const ret = wasm.__wbg_get_partmesh_positions(this.__wbg_ptr);
        var v1 = getArrayF32FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 4, 4);
        return v1;
    }
    /**
     * 仅在 SolidWorks 零件的所有体均为封闭实体时启用透明材质背面剔除。
     * @returns {boolean}
     */
    get solid() {
        const ret = wasm.__wbg_get_partmesh_solid(this.__wbg_ptr);
        return ret !== 0;
    }
    /**
     * SolidWorks 按颜色区间存储漫反射系数、镜面强度和光泽度。
     * @returns {Float32Array}
     */
    get specular() {
        const ret = wasm.__wbg_get_partmesh_specular(this.__wbg_ptr);
        var v1 = getArrayF32FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 4, 4);
        return v1;
    }
    /**
     * 每个装饰螺纹面的三角形起止（右开）、首顶点及其在 thread_v 中的偏移。
     * @returns {Uint32Array}
     */
    get thread_ranges() {
        const ret = wasm.__wbg_get_partmesh_thread_ranges(this.__wbg_ptr);
        var v1 = getArrayU32FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 4, 4);
        return v1;
    }
    /**
     * 螺纹面逐顶点的轴向距离，以螺距为单位。
     * @returns {Float32Array}
     */
    get thread_v() {
        const ret = wasm.__wbg_get_partmesh_thread_v(this.__wbg_ptr);
        var v1 = getArrayF32FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 4, 4);
        return v1;
    }
    /**
     * @returns {string}
     */
    get warning() {
        let deferred1_0;
        let deferred1_1;
        try {
            const ret = wasm.__wbg_get_partmesh_warning(this.__wbg_ptr);
            deferred1_0 = ret[0];
            deferred1_1 = ret[1];
            return getStringFromWasm0(ret[0], ret[1]);
        } finally {
            wasm.__wbindgen_free(deferred1_0, deferred1_1, 1);
        }
    }
    /**
     * 按折线编号保存装饰焊缝半径（毫米），普通线为零，末尾连续零省略。
     * @returns {Float32Array}
     */
    get weld_radii() {
        const ret = wasm.__wbg_get_partmesh_weld_radii(this.__wbg_ptr);
        var v1 = getArrayF32FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 4, 4);
        return v1;
    }
    /**
     * 连续同色三角形闭区间 [first0, last0, first1, last1, ...]，对应 Online3DViewer brep_faces。
     * @param {Uint32Array} arg0
     */
    set color_ranges(arg0) {
        const ptr0 = passArray32ToWasm0(arg0, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        wasm.__wbg_set_partmesh_color_ranges(this.__wbg_ptr, ptr0, len0);
    }
    /**
     * 与 color_ranges 一一对应的 RGBA 浮点颜色 [r, g, b, a, ...]，分量范围 0.0..=1.0。
     * @param {Float32Array} arg0
     */
    set color_values(arg0) {
        const ptr0 = passArrayF32ToWasm0(arg0, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        wasm.__wbg_set_partmesh_color_values(this.__wbg_ptr, ptr0, len0);
    }
    /**
     * 零件显示状态附加的不透明度（0 到 1），不改写面本身的材质。
     * @param {number | null} [arg0]
     */
    set display_opacity(arg0) {
        wasm.__wbg_set_partmesh_display_opacity(this.__wbg_ptr, isLikeNone(arg0) ? Number.MAX_SAFE_INTEGER : Math.fround(arg0));
    }
    /**
     * @param {PartImage[]} arg0
     */
    set images(arg0) {
        const ptr0 = passArrayJsValueToWasm0(arg0, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        wasm.__wbg_set_partmesh_images(this.__wbg_ptr, ptr0, len0);
    }
    /**
     * @param {Uint32Array} arg0
     */
    set indices(arg0) {
        const ptr0 = passArray32ToWasm0(arg0, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        wasm.__wbg_set_partmesh_indices(this.__wbg_ptr, ptr0, len0);
    }
    /**
     * @param {PartLabel[]} arg0
     */
    set labels(arg0) {
        const ptr0 = passArrayJsValueToWasm0(arg0, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        wasm.__wbg_set_partmesh_labels(this.__wbg_ptr, ptr0, len0);
    }
    /**
     * 每条曲线的 COLORREF，未指定线色时沿用查看器默认线材质。
     * @param {Uint32Array} arg0
     */
    set line_colors(arg0) {
        const ptr0 = passArray32ToWasm0(arg0, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        wasm.__wbg_set_partmesh_line_colors(this.__wbg_ptr, ptr0, len0);
    }
    /**
     * 每条折线结束顶点下标（右开）。
     * @param {Uint32Array} arg0
     */
    set line_ends(arg0) {
        const ptr0 = passArray32ToWasm0(arg0, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        wasm.__wbg_set_partmesh_line_ends(this.__wbg_ptr, ptr0, len0);
    }
    /**
     * 每条尺寸线的标注平面单位法向量，普通草图用零向量，没有标注时整表为空。
     * @param {Float32Array} arg0
     */
    set line_normals(arg0) {
        const ptr0 = passArrayF32ToWasm0(arg0, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        wasm.__wbg_set_partmesh_line_normals(this.__wbg_ptr, ptr0, len0);
    }
    /**
     * 直径符号每笔的尺寸锚点（毫米）、横轴和法向，普通线为零，省略末尾连续零。
     * @param {Float32Array} arg0
     */
    set line_pivots(arg0) {
        const ptr0 = passArrayF32ToWasm0(arg0, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        wasm.__wbg_set_partmesh_line_pivots(this.__wbg_ptr, ptr0, len0);
    }
    /**
     * 曲线可与三角面共存，首条折线从独立的顶点区间开始。
     * @param {number} arg0
     */
    set line_start(arg0) {
        wasm.__wbg_set_partmesh_line_start(this.__wbg_ptr, arg0);
    }
    /**
     * 显示列表中的图元样式，0 为实线，1 为长短交替中心线，2 为实心三角形，3、4 为表格首线和续线，5 至 7 为黑白、黄、绿单点质心标记，8 为基准轴长点划线，9 至 16 为 2 至 9 像素宽的实线。
     * @param {Uint8Array} arg0
     */
    set line_styles(arg0) {
        const ptr0 = passArray8ToWasm0(arg0, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        wasm.__wbg_set_partmesh_line_styles(this.__wbg_ptr, ptr0, len0);
    }
    /**
     * @param {Float32Array} arg0
     */
    set normals(arg0) {
        const ptr0 = passArrayF32ToWasm0(arg0, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        wasm.__wbg_set_partmesh_normals(this.__wbg_ptr, ptr0, len0);
    }
    /**
     * @param {Float32Array} arg0
     */
    set positions(arg0) {
        const ptr0 = passArrayF32ToWasm0(arg0, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        wasm.__wbg_set_partmesh_positions(this.__wbg_ptr, ptr0, len0);
    }
    /**
     * 仅在 SolidWorks 零件的所有体均为封闭实体时启用透明材质背面剔除。
     * @param {boolean} arg0
     */
    set solid(arg0) {
        wasm.__wbg_set_partmesh_solid(this.__wbg_ptr, arg0);
    }
    /**
     * SolidWorks 按颜色区间存储漫反射系数、镜面强度和光泽度。
     * @param {Float32Array} arg0
     */
    set specular(arg0) {
        const ptr0 = passArrayF32ToWasm0(arg0, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        wasm.__wbg_set_partmesh_specular(this.__wbg_ptr, ptr0, len0);
    }
    /**
     * 每个装饰螺纹面的三角形起止（右开）、首顶点及其在 thread_v 中的偏移。
     * @param {Uint32Array} arg0
     */
    set thread_ranges(arg0) {
        const ptr0 = passArray32ToWasm0(arg0, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        wasm.__wbg_set_partmesh_thread_ranges(this.__wbg_ptr, ptr0, len0);
    }
    /**
     * 螺纹面逐顶点的轴向距离，以螺距为单位。
     * @param {Float32Array} arg0
     */
    set thread_v(arg0) {
        const ptr0 = passArrayF32ToWasm0(arg0, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        wasm.__wbg_set_partmesh_thread_v(this.__wbg_ptr, ptr0, len0);
    }
    /**
     * @param {string} arg0
     */
    set warning(arg0) {
        const ptr0 = passStringToWasm0(arg0, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
        const len0 = WASM_VECTOR_LEN;
        wasm.__wbg_set_partmesh_warning(this.__wbg_ptr, ptr0, len0);
    }
    /**
     * 按折线编号保存装饰焊缝半径（毫米），普通线为零，末尾连续零省略。
     * @param {Float32Array} arg0
     */
    set weld_radii(arg0) {
        const ptr0 = passArrayF32ToWasm0(arg0, wasm.__wbindgen_malloc);
        const len0 = WASM_VECTOR_LEN;
        wasm.__wbg_set_partmesh_weld_radii(this.__wbg_ptr, ptr0, len0);
    }
}
if (Symbol.dispose) PartMesh.prototype[Symbol.dispose] = PartMesh.prototype.free;

export class ViewKey {
    __destroy_into_raw() {
        const ptr = this.__wbg_ptr;
        this.__wbg_ptr = 0;
        ViewKeyFinalization.unregister(this);
        return ptr;
    }
    free() {
        const ptr = this.__destroy_into_raw();
        wasm.__wbg_viewkey_free(ptr, 0);
    }
    constructor() {
        const ret = wasm.viewkey_new();
        this.__wbg_ptr = ret;
        ViewKeyFinalization.register(this, this.__wbg_ptr, this);
        return this;
    }
    /**
     * @returns {Uint8Array}
     */
    public_key() {
        const ret = wasm.viewkey_public_key(this.__wbg_ptr);
        var v1 = getArrayU8FromWasm0(ret[0], ret[1]).slice();
        wasm.__wbindgen_free(ret[0], ret[1] * 1, 1);
        return v1;
    }
}
if (Symbol.dispose) ViewKey.prototype[Symbol.dispose] = ViewKey.prototype.free;

/**
 * @param {string} extension
 * @param {Uint8Array} bytes
 * @returns {PartMesh}
 */
export function decode(extension, bytes) {
    const ptr0 = passStringToWasm0(extension, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    const ptr1 = passArray8ToWasm0(bytes, wasm.__wbindgen_malloc);
    const len1 = WASM_VECTOR_LEN;
    const ret = wasm.decode(ptr0, len0, ptr1, len1);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return PartMesh.__wrap(ret[0]);
}

/**
 * @param {Uint8Array} bytes
 * @returns {Assembly}
 */
export function decode_assembly(bytes) {
    const ptr0 = passArray8ToWasm0(bytes, wasm.__wbindgen_malloc);
    const len0 = WASM_VECTOR_LEN;
    const ret = wasm.decode_assembly(ptr0, len0);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return Assembly.__wrap(ret[0]);
}

/**
 * @param {FileSource} source
 * @returns {Assembly}
 */
export function decode_assembly_source(source) {
    _assertClass(source, FileSource);
    var ptr0 = source.__destroy_into_raw();
    const ret = wasm.decode_assembly_source(ptr0);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return Assembly.__wrap(ret[0]);
}

/**
 * @param {string} extension
 * @param {FileSource} source
 * @returns {PartMesh}
 */
export function decode_source(extension, source) {
    const ptr0 = passStringToWasm0(extension, wasm.__wbindgen_malloc, wasm.__wbindgen_realloc);
    const len0 = WASM_VECTOR_LEN;
    _assertClass(source, FileSource);
    var ptr1 = source.__destroy_into_raw();
    const ret = wasm.decode_source(ptr0, len0, ptr1);
    if (ret[2]) {
        throw takeFromExternrefTable0(ret[1]);
    }
    return PartMesh.__wrap(ret[0]);
}
function __wbg_get_imports() {
    const import0 = {
        __proto__: null,
        __wbg___wbindgen_is_function_1ff95bcc5517c252: function(arg0) {
            const ret = typeof(arg0) === 'function';
            return ret;
        },
        __wbg___wbindgen_is_object_a27215656b807791: function(arg0) {
            const val = arg0;
            const ret = typeof(val) === 'object' && val !== null;
            return ret;
        },
        __wbg___wbindgen_is_string_ea5e6cc2e4141dfe: function(arg0) {
            const ret = typeof(arg0) === 'string';
            return ret;
        },
        __wbg___wbindgen_is_undefined_c05833b95a3cf397: function(arg0) {
            const ret = arg0 === undefined;
            return ret;
        },
        __wbg___wbindgen_number_get_394265ed1e1b84ee: function(arg0, arg1) {
            const obj = arg1;
            const ret = typeof(obj) === 'number' ? obj : undefined;
            getDataViewMemory0().setFloat64(arg0 + 8 * 1, isLikeNone(ret) ? 0 : ret, true);
            getDataViewMemory0().setInt32(arg0 + 4 * 0, !isLikeNone(ret), true);
        },
        __wbg___wbindgen_throw_344f42d3211c4765: function(arg0, arg1) {
            throw new Error(getStringFromWasm0(arg0, arg1));
        },
        __wbg_assemblylight_new: function(arg0) {
            const ret = AssemblyLight.__wrap(arg0);
            return ret;
        },
        __wbg_call_a6e5c5dce5018821: function() { return handleError(function (arg0, arg1, arg2) {
            const ret = arg0.call(arg1, arg2);
            return ret;
        }, arguments); },
        __wbg_crypto_38df2bab126b63dc: function(arg0) {
            const ret = arg0.crypto;
            return ret;
        },
        __wbg_getRandomValues_c44a50d8cfdaebeb: function() { return handleError(function (arg0, arg1) {
            arg0.getRandomValues(arg1);
        }, arguments); },
        __wbg_get_78f252d074a84d0b: function() { return handleError(function (arg0, arg1) {
            const ret = Reflect.get(arg0, arg1);
            return ret;
        }, arguments); },
        __wbg_length_1f0964f4a5e2c6d8: function(arg0) {
            const ret = arg0.length;
            return ret;
        },
        __wbg_msCrypto_bd5a034af96bcba6: function(arg0) {
            const ret = arg0.msCrypto;
            return ret;
        },
        __wbg_new_with_length_e6785c33c8e4cce8: function(arg0) {
            const ret = new Uint8Array(arg0 >>> 0);
            return ret;
        },
        __wbg_node_84ea875411254db1: function(arg0) {
            const ret = arg0.node;
            return ret;
        },
        __wbg_now_86c0d4ba3fa605b8: function() {
            const ret = Date.now();
            return ret;
        },
        __wbg_partimage_new: function(arg0) {
            const ret = PartImage.__wrap(arg0);
            return ret;
        },
        __wbg_partimage_unwrap: function(arg0) {
            const ret = PartImage.__unwrap(arg0);
            return ret;
        },
        __wbg_partlabel_new: function(arg0) {
            const ret = PartLabel.__wrap(arg0);
            return ret;
        },
        __wbg_partlabel_unwrap: function(arg0) {
            const ret = PartLabel.__unwrap(arg0);
            return ret;
        },
        __wbg_process_44c7a14e11e9f69e: function(arg0) {
            const ret = arg0.process;
            return ret;
        },
        __wbg_prototypesetcall_4770620bbe4688a0: function(arg0, arg1, arg2) {
            Uint8Array.prototype.set.call(getArrayU8FromWasm0(arg0, arg1), arg2);
        },
        __wbg_randomFillSync_6c25eac9869eb53c: function() { return handleError(function (arg0, arg1) {
            arg0.randomFillSync(arg1);
        }, arguments); },
        __wbg_require_b4edbdcf3e2a1ef0: function() { return handleError(function () {
            const ret = module.require;
            return ret;
        }, arguments); },
        __wbg_static_accessor_GLOBAL_4ef717fb391d88b7: function() {
            const ret = typeof global === 'undefined' ? null : global;
            return isLikeNone(ret) ? 0 : addToExternrefTable0(ret);
        },
        __wbg_static_accessor_GLOBAL_THIS_8d1badc68b5a74f4: function() {
            const ret = typeof globalThis === 'undefined' ? null : globalThis;
            return isLikeNone(ret) ? 0 : addToExternrefTable0(ret);
        },
        __wbg_static_accessor_SELF_146583524fe1469b: function() {
            const ret = typeof self === 'undefined' ? null : self;
            return isLikeNone(ret) ? 0 : addToExternrefTable0(ret);
        },
        __wbg_static_accessor_WINDOW_f2829a2234d7819e: function() {
            const ret = typeof window === 'undefined' ? null : window;
            return isLikeNone(ret) ? 0 : addToExternrefTable0(ret);
        },
        __wbg_subarray_3ed232c8a6baee09: function(arg0, arg1, arg2) {
            const ret = arg0.subarray(arg1 >>> 0, arg2 >>> 0);
            return ret;
        },
        __wbg_versions_276b2795b1c6a219: function(arg0) {
            const ret = arg0.versions;
            return ret;
        },
        __wbindgen_cast_0000000000000001: function(arg0, arg1) {
            // Cast intrinsic for `Ref(Slice(U8)) -> NamedExternref("Uint8Array")`.
            const ret = getArrayU8FromWasm0(arg0, arg1);
            return ret;
        },
        __wbindgen_cast_0000000000000002: function(arg0, arg1) {
            // Cast intrinsic for `Ref(String) -> Externref`.
            const ret = getStringFromWasm0(arg0, arg1);
            return ret;
        },
        __wbindgen_init_externref_table: function() {
            const table = wasm.__wbindgen_externrefs;
            const offset = table.grow(4);
            table.set(0, undefined);
            table.set(offset + 0, undefined);
            table.set(offset + 1, null);
            table.set(offset + 2, true);
            table.set(offset + 3, false);
        },
    };
    return {
        __proto__: null,
        "./swz_solidworks_bg.js": import0,
    };
}

const AssemblyFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_assembly_free(ptr, 1));
const AssemblyLightFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_assemblylight_free(ptr, 1));
const FileSourceFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_filesource_free(ptr, 1));
const InstanceFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_instance_free(ptr, 1));
const PartImageFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_partimage_free(ptr, 1));
const PartLabelFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_partlabel_free(ptr, 1));
const PartMeshFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_partmesh_free(ptr, 1));
const ViewKeyFinalization = (typeof FinalizationRegistry === 'undefined')
    ? { register: () => {}, unregister: () => {} }
    : new FinalizationRegistry(ptr => wasm.__wbg_viewkey_free(ptr, 1));

function addToExternrefTable0(obj) {
    const idx = wasm.__externref_table_alloc();
    wasm.__wbindgen_externrefs.set(idx, obj);
    return idx;
}

function _assertClass(instance, klass) {
    if (!(instance instanceof klass)) {
        throw new Error(`expected instance of ${klass.name}`);
    }
}

function getArrayF32FromWasm0(ptr, len) {
    ptr = ptr >>> 0;
    return getFloat32ArrayMemory0().subarray(ptr / 4, ptr / 4 + len);
}

function getArrayF64FromWasm0(ptr, len) {
    ptr = ptr >>> 0;
    return getFloat64ArrayMemory0().subarray(ptr / 8, ptr / 8 + len);
}

function getArrayJsValueFromWasm0(ptr, len) {
    ptr = ptr >>> 0;
    const mem = getDataViewMemory0();
    const result = [];
    for (let i = ptr; i < ptr + 4 * len; i += 4) {
        result.push(wasm.__wbindgen_externrefs.get(mem.getUint32(i, true)));
    }
    wasm.__externref_drop_slice(ptr, len);
    return result;
}

function getArrayU32FromWasm0(ptr, len) {
    ptr = ptr >>> 0;
    return getUint32ArrayMemory0().subarray(ptr / 4, ptr / 4 + len);
}

function getArrayU8FromWasm0(ptr, len) {
    ptr = ptr >>> 0;
    return getUint8ArrayMemory0().subarray(ptr / 1, ptr / 1 + len);
}

let cachedDataViewMemory0 = null;
function getDataViewMemory0() {
    if (cachedDataViewMemory0 === null || cachedDataViewMemory0.buffer.detached === true || (cachedDataViewMemory0.buffer.detached === undefined && cachedDataViewMemory0.buffer !== wasm.memory.buffer)) {
        cachedDataViewMemory0 = new DataView(wasm.memory.buffer);
    }
    return cachedDataViewMemory0;
}

let cachedFloat32ArrayMemory0 = null;
function getFloat32ArrayMemory0() {
    if (cachedFloat32ArrayMemory0 === null || cachedFloat32ArrayMemory0.byteLength === 0) {
        cachedFloat32ArrayMemory0 = new Float32Array(wasm.memory.buffer);
    }
    return cachedFloat32ArrayMemory0;
}

let cachedFloat64ArrayMemory0 = null;
function getFloat64ArrayMemory0() {
    if (cachedFloat64ArrayMemory0 === null || cachedFloat64ArrayMemory0.byteLength === 0) {
        cachedFloat64ArrayMemory0 = new Float64Array(wasm.memory.buffer);
    }
    return cachedFloat64ArrayMemory0;
}

function getStringFromWasm0(ptr, len) {
    return decodeText(ptr >>> 0, len);
}

let cachedUint32ArrayMemory0 = null;
function getUint32ArrayMemory0() {
    if (cachedUint32ArrayMemory0 === null || cachedUint32ArrayMemory0.byteLength === 0) {
        cachedUint32ArrayMemory0 = new Uint32Array(wasm.memory.buffer);
    }
    return cachedUint32ArrayMemory0;
}

let cachedUint8ArrayMemory0 = null;
function getUint8ArrayMemory0() {
    if (cachedUint8ArrayMemory0 === null || cachedUint8ArrayMemory0.byteLength === 0) {
        cachedUint8ArrayMemory0 = new Uint8Array(wasm.memory.buffer);
    }
    return cachedUint8ArrayMemory0;
}

function handleError(f, args) {
    try {
        return f.apply(this, args);
    } catch (e) {
        const idx = addToExternrefTable0(e);
        wasm.__wbindgen_exn_store(idx);
    }
}

function isLikeNone(x) {
    return x === undefined || x === null;
}

function passArray32ToWasm0(arg, malloc) {
    const ptr = malloc(arg.length * 4, 4) >>> 0;
    getUint32ArrayMemory0().set(arg, ptr / 4);
    WASM_VECTOR_LEN = arg.length;
    return ptr;
}

function passArray8ToWasm0(arg, malloc) {
    const ptr = malloc(arg.length * 1, 1) >>> 0;
    getUint8ArrayMemory0().set(arg, ptr / 1);
    WASM_VECTOR_LEN = arg.length;
    return ptr;
}

function passArrayF32ToWasm0(arg, malloc) {
    const ptr = malloc(arg.length * 4, 4) >>> 0;
    getFloat32ArrayMemory0().set(arg, ptr / 4);
    WASM_VECTOR_LEN = arg.length;
    return ptr;
}

function passArrayF64ToWasm0(arg, malloc) {
    const ptr = malloc(arg.length * 8, 8) >>> 0;
    getFloat64ArrayMemory0().set(arg, ptr / 8);
    WASM_VECTOR_LEN = arg.length;
    return ptr;
}

function passArrayJsValueToWasm0(array, malloc) {
    const ptr = malloc(array.length * 4, 4) >>> 0;
    for (let i = 0; i < array.length; i++) {
        const add = addToExternrefTable0(array[i]);
        getDataViewMemory0().setUint32(ptr + 4 * i, add, true);
    }
    WASM_VECTOR_LEN = array.length;
    return ptr;
}

function passStringToWasm0(arg, malloc, realloc) {
    if (realloc === undefined) {
        const buf = cachedTextEncoder.encode(arg);
        const ptr = malloc(buf.length, 1) >>> 0;
        getUint8ArrayMemory0().subarray(ptr, ptr + buf.length).set(buf);
        WASM_VECTOR_LEN = buf.length;
        return ptr;
    }

    let len = arg.length;
    let ptr = malloc(len, 1) >>> 0;

    const mem = getUint8ArrayMemory0();

    let offset = 0;

    for (; offset < len; offset++) {
        const code = arg.charCodeAt(offset);
        if (code > 0x7F) break;
        mem[ptr + offset] = code;
    }
    if (offset !== len) {
        if (offset !== 0) {
            arg = arg.slice(offset);
        }
        ptr = realloc(ptr, len, len = offset + arg.length * 3, 1) >>> 0;
        const view = getUint8ArrayMemory0().subarray(ptr + offset, ptr + len);
        const ret = cachedTextEncoder.encodeInto(arg, view);

        offset += ret.written;
        ptr = realloc(ptr, len, offset, 1) >>> 0;
    }

    WASM_VECTOR_LEN = offset;
    return ptr;
}

function takeFromExternrefTable0(idx) {
    const value = wasm.__wbindgen_externrefs.get(idx);
    wasm.__externref_table_dealloc(idx);
    return value;
}

let cachedTextDecoder = new TextDecoder('utf-8', { ignoreBOM: true, fatal: true });
cachedTextDecoder.decode();
const MAX_SAFARI_DECODE_BYTES = 2146435072;
let numBytesDecoded = 0;
function decodeText(ptr, len) {
    numBytesDecoded += len;
    if (numBytesDecoded >= MAX_SAFARI_DECODE_BYTES) {
        cachedTextDecoder = new TextDecoder('utf-8', { ignoreBOM: true, fatal: true });
        cachedTextDecoder.decode();
        numBytesDecoded = len;
    }
    return cachedTextDecoder.decode(getUint8ArrayMemory0().subarray(ptr, ptr + len));
}

const cachedTextEncoder = new TextEncoder();

if (!('encodeInto' in cachedTextEncoder)) {
    cachedTextEncoder.encodeInto = function (arg, view) {
        const buf = cachedTextEncoder.encode(arg);
        view.set(buf);
        return {
            read: arg.length,
            written: buf.length
        };
    };
}

let WASM_VECTOR_LEN = 0;

let wasmModule, wasmInstance, wasm;
function __wbg_finalize_init(instance, module) {
    wasmInstance = instance;
    wasm = instance.exports;
    wasmModule = module;
    cachedDataViewMemory0 = null;
    cachedFloat32ArrayMemory0 = null;
    cachedFloat64ArrayMemory0 = null;
    cachedUint32ArrayMemory0 = null;
    cachedUint8ArrayMemory0 = null;
    wasm.__wbindgen_start();
    return wasm;
}

async function __wbg_load(module, imports) {
    if (typeof Response === 'function' && module instanceof Response) {
        if (typeof WebAssembly.instantiateStreaming === 'function') {
            try {
                return await WebAssembly.instantiateStreaming(module, imports);
            } catch (e) {
                const validResponse = module.ok && expectedResponseType(module.type);

                if (validResponse && module.headers.get('Content-Type') !== 'application/wasm') {
                    console.warn("`WebAssembly.instantiateStreaming` failed because your server does not serve Wasm with `application/wasm` MIME type. Falling back to `WebAssembly.instantiate` which is slower. Original error:\n", e);

                } else { throw e; }
            }
        }

        const bytes = await module.arrayBuffer();
        return await WebAssembly.instantiate(bytes, imports);
    } else {
        const instance = await WebAssembly.instantiate(module, imports);

        if (instance instanceof WebAssembly.Instance) {
            return { instance, module };
        } else {
            return instance;
        }
    }

    function expectedResponseType(type) {
        switch (type) {
            case 'basic': case 'cors': case 'default': return true;
        }
        return false;
    }
}

function initSync(module) {
    if (wasm !== undefined) return wasm;


    if (module !== undefined) {
        if (Object.getPrototypeOf(module) === Object.prototype) {
            ({module} = module)
        } else {
            console.warn('using deprecated parameters for `initSync()`; pass a single object instead')
        }
    }

    const imports = __wbg_get_imports();
    if (!(module instanceof WebAssembly.Module)) {
        module = new WebAssembly.Module(module);
    }
    const instance = new WebAssembly.Instance(module, imports);
    return __wbg_finalize_init(instance, module);
}

async function __wbg_init(module_or_path) {
    if (wasm !== undefined) return wasm;


    if (module_or_path !== undefined) {
        if (Object.getPrototypeOf(module_or_path) === Object.prototype) {
            ({module_or_path} = module_or_path)
        } else {
            console.warn('using deprecated parameters for the initialization function; pass a single object instead')
        }
    }

    if (module_or_path === undefined) {
        module_or_path = new URL('swz_solidworks_bg.wasm', import.meta.url);
    }
    const imports = __wbg_get_imports();

    if (typeof module_or_path === 'string' || (typeof Request === 'function' && module_or_path instanceof Request) || (typeof URL === 'function' && module_or_path instanceof URL)) {
        module_or_path = fetch(module_or_path);
    }

    const { instance, module } = await __wbg_load(await module_or_path, imports);

    return __wbg_finalize_init(instance, module);
}

export { initSync, __wbg_init as default };
