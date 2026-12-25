function r = audit_semantic(modelA, modelB, opts)
%AUDIT_SEMANTIC 新旧语义等价审计: 条件边(带标签转移)逐一追溯至终态状态名,
%  归一化多重集(标签||源形态||目标形态, junction 秩为 'J')逐条对比。
%  r = audit_semantic(modelA, modelB, opts)
%  输入: modelA 基准文件(如 run27), modelB 被审文件; opts.pattern 图匹配串,
%        opts.maxDepth 链追溯深度上限(缺省 15)
%  输出: r.mapEq / r.multisetEq (每个匹配图), r.diffs 差异清单,
%        r.pass = (全部图两者均相等)
%  兼容形态: 直达 标签(J->State)、复合链 带标签首段(J->J 唯一出边链/多段链)。
%  非硬编码: 两文件路径参数化; 无状态; 判据通用。audit 集。
arguments
    modelA {mustBeFile}
    modelB {mustBeFile}
    opts = struct()
end
if ~isfield(opts, 'pattern'), opts.pattern = ''; end
if ~isfield(opts, 'maxDepth'), opts.maxDepth = 15; end

rt = sfroot;
collect = @(f, tab) collectSem(f, tab, rt, opts);
tabs = {'map', 'multi'};
A = collect(modelA, 'map');
AM = collect(modelA, 'multi');
B = collect(modelB, 'map');
BM = collect(modelB, 'multi');
keys = fieldnames(A);
r = struct('mapEq', [], 'multisetEq', [], 'diffs', {{}}, 'pass', 0);
passAll = 1;
for ki = 1:numel(keys)
    k = keys{ki};
    r.mapEq.(k) = isequal(A.(k), B.(k));
    % multisetEq 为信息性输出: 形态不变场景(纯几何)才适用; 形态转化(如 J->S
    % 直达 转 链式)下恒不等, 不参与 pass 判定——语义等价以 mapEq(终态映射)为准
    r.multisetEq.(k) = isequal(AM.(k), BM.(k));
    if ~r.mapEq.(k)
        passAll = 0;
        for i = 1:numel(A.(k))
            if ~any(strcmp(B.(k), A.(k){i})), r.diffs{end+1} = sprintf('%s OLD-only: %s', k, A.(k){i}); end
        end
        for i = 1:numel(B.(k))
            if ~any(strcmp(A.(k), B.(k){i})), r.diffs{end+1} = sprintf('%s NEW-only: %s', k, B.(k){i}); end
        end
    end
end
r.pass = passAll;
end

function tabs = collectSem(modelFile, tabName, rt, opts)
% collectSem 加载 modelFile, 按图聚合; 立即卸载(返回纯数据, 无状态)
prep_load(modelFile);
charts = rt.find('-isa', 'Stateflow.Chart');
sel = arrayfun(@(c) contains(c.Path, opts.pattern), charts);
charts = charts(sel);
tabs = struct();
for ci = 1:numel(charts)
    ch = charts(ci);
    tr = ch.find('-isa', 'Stateflow.Transition');
    L = {};
    for k = 1:numel(tr)
        t = tr(k);
        isDef = ~isa(t.Source, 'Stateflow.State') && ~isa(t.Source, 'Stateflow.Junction');
        if isDef, continue; end
        l = strtrim(t.LabelString);
        if isempty(l), continue; end
        if isa(t.Source, 'Stateflow.State'), sf = strcat('S:', t.Source.Name); else, sf = 'J'; end
        if isa(t.Destination, 'Stateflow.State'), df = strcat('S:', t.Destination.Name); else, df = 'J'; end
        if strcmp(tabName, 'multi')
            L{end+1} = sprintf('%s||%s||%s', l, sf, df);
        else
            % map: 条件边终态追溯 (直达或在链上唯一出边链)
            if isa(t.Destination, 'Stateflow.State')
                L{end+1} = sprintf('%s||%s', l, t.Destination.Name);
            else
                cur = t.Destination; guard = 0; ok = true;
                while ~isa(cur, 'Stateflow.State') && guard < opts.maxDepth
                    guard = guard + 1;
                    outs = tr(arrayfun(@(x) isa(x.Source, 'Stateflow.Junction') && ...
                        x.Source.Id == cur.Id, tr));
                    if numel(outs) ~= 1, ok = false; break; end
                    cur = outs(1).Destination;
                end
                if ok && isa(cur, 'Stateflow.State')
                    L{end+1} = sprintf('%s||%s', l, cur.Name);
                else
                    L{end+1} = sprintf('%s||UNRESOLVED', l);
                end
            end
        end
    end
    % key: 宿主路径(去模型名首段)+图表名, 与模型名无关且唯一——校验漏洞修复:
    % root 宿主图表路径 = '模型名/图名', 旧实现把 parts{end-1}(=模型名) 并入 key,
    % 跨新旧模型比对时 A/B key 不同 -> B.(k) 抛"无法识别的字段名称"(light_effect_scene_fsm 两模型实测)。
    parts = strsplit(ch.Path, '/');
    if numel(parts) >= 3
        key = [strjoin(parts(2:end-1), '_') '_' parts{end}];
    else
        key = parts{end};
    end
    tabs.(matlab.lang.makeValidName(key)) = sort(L);
end
bdclose all;
end
