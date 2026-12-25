function s = prep_load(modelFile)
%PREP_LOAD 测量前置纪律：哈希记录 + 全清场后加载, 防会话残留污染。
%  s = prep_load(modelFile)
%  输入: modelFile - .slx/.mdl 绝对路径
%  输出: s  - struct(modelName, bytes, checksum, bdroot, loaded)
%  副作用: bdclose all -> load_system(modelFile)。测量后由调用者自行 bdclose all。
%  非硬编码: 路径一键传入; 无状态; 不修改模型。
%  audit 集 (可复用层 scripts/)
arguments
    modelFile {mustBeFile}
end
s.modelFile = modelFile;
d = dir(modelFile);
s.bytes = d.bytes;
try
    s.checksum = Simulink.getFileChecksum(modelFile);
catch
    % 降级: java 散列
    md = java.security.MessageDigest.getInstance('SHA-256');
    f = java.io.FileInputStream(java.io.File(modelFile));
    buf = javaArray('java.lang.Byte', 8192);
    n = f.read(buf);
    while n ~= -1
        md.update(buf, 0, n);
        n = f.read(buf);
    end
    f.close();
    hex = arrayfun(@(b) sprintf('%02x', bitand(b, 255)), double(md.digest()), 'UniformOutput', false);
    s.checksum = [hex{:}];
end
bdclose all;
pause(0.5);
load_system(modelFile);
s.modelName = get_param(bdroot, 'Name');
s.bdroot = bdroot;
s.loaded = bdIsLoaded(s.modelName);
if ~s.loaded
    error('audit:loadfail', 'load_system failed: %s', modelFile);
end
end
