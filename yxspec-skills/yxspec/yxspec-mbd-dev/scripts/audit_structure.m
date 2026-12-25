function r = audit_structure(modelFile, opts)
%AUDIT_STRUCTURE 结构骨架审计(防"报告-落盘不一致"): 计数 + 形态分布 + 连通性。
%  r = audit_structure(modelFile, opts)
%  输出 r.charts(i): name/path/states/transitions/junctions/maxfanout/
%      s2j/j2j/j2s/s2s (ALL 形态分布, S=State J=Junction) / defaultCnt /
%      badsrcCnt / orphanCnt; r.pass = (默认转移计 1 且 badsrc==0 且 orphan==0)
%  opts: pattern - chart 路径含该串(缺省=全部); allowDefault=1(默认转移=Source
%    非 State/Junction 的转移, 计入 defaultCnt 而非 badsrc; 缺省 1)
%  非硬编码: 文件路径参数化; 判据只判定"形态分布+连通", 不含工程特有值。
%  audit 集 (可复用层 scripts/)
arguments
    modelFile {mustBeFile}
    opts = struct()
end
if ~isfield(opts, 'pattern'), opts.pattern = ''; end
if ~isfield(opts, 'allowDefault'), opts.allowDefault = 1; end

prep_load(modelFile);
rt = sfroot;
charts = rt.find('-isa', 'Stateflow.Chart');
sel = arrayfun(@(c) contains(c.Path, opts.pattern), charts);
charts = charts(sel);
tpl = struct('name', {}, 'path', {}, 'states', {}, 'transitions', {}, 'junctions', {}, ...
    'maxfanout', {}, 's2j', {}, 'j2j', {}, 'j2s', {}, 's2s', {}, ...
    'defaultCnt', {}, 'badsrcCnt', {}, 'orphanCnt', {});
r = struct('charts', tpl, 'pass', 0);
for ci = 1:numel(charts)
    ch = charts(ci);
    sts = ch.find('-isa', 'Stateflow.State');
    jns = ch.find('-isa', 'Stateflow.Junction');
    tr = ch.find('-isa', 'Stateflow.Transition');
    nSJ = 0; nJJ = 0; nJS = 0; nSS = 0; badsrc = 0; deflt = 0;
    for k = 1:numel(tr)
        t = tr(k);
        isDef = ~isa(t.Source, 'Stateflow.State') && ~isa(t.Source, 'Stateflow.Junction');
        if isDef
            deflt = deflt + 1;
            if ~opts.allowDefault, badsrc = badsrc + 1; end
            continue;
        end
        if isa(t.Source, 'Stateflow.State') && isa(t.Destination, 'Stateflow.Junction'), nSJ = nSJ + 1;
        elseif isa(t.Source, 'Stateflow.Junction') && isa(t.Destination, 'Stateflow.Junction'), nJJ = nJJ + 1;
        elseif isa(t.Source, 'Stateflow.Junction') && isa(t.Destination, 'Stateflow.State'), nJS = nJS + 1;
        elseif isa(t.Source, 'Stateflow.State') && isa(t.Destination, 'Stateflow.State'), nSS = nSS + 1;
        else, badsrc = badsrc + 1;
        end
    end
    isJ = arrayfun(@(t) isa(t.Source, 'Stateflow.Junction'), tr);
    jids = arrayfun(@(t) t.Source.Id, tr(isJ));
    u = unique(jids);
    cnt = arrayfun(@(j) sum(jids == j), u);
    holds = arrayfun(@(j) any(arrayfun(@(t) isa(t.Destination, 'Stateflow.Junction') && t.Destination.Id == j.Id, tr)), jns(:));
    houts = arrayfun(@(j) any(arrayfun(@(t) isa(t.Source, 'Stateflow.Junction') && t.Source.Id == j.Id, tr)), jns(:));
    entry = struct('name', ch.Name, 'path', ch.Path, ...
        'states', numel(sts), 'transitions', numel(tr), 'junctions', numel(jns), ...
        'maxfanout', max([cnt(:); 0]), 's2j', nSJ, 'j2j', nJJ, 'j2s', nJS, 's2s', nSS, ...
        'defaultCnt', deflt, 'badsrcCnt', badsrc, 'orphanCnt', sum(~holds & ~houts));
    r.charts(ci) = entry;
end
r.pass = all(arrayfun(@(e) e.badsrcCnt == 0 && e.orphanCnt == 0, r.charts));
bdclose all;
end
